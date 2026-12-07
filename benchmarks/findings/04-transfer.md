# 04 — File transfer (SFTP/FTP) and comparison with OpenSSH / FileZilla

Baseline: v0.9.0 (d0270e3). Measured code: the real `sftp_upload` / `sftp_download` Tauri commands (sftp.rs), inside the `cargo test
--release` binary (release profile, LTO), against an external OpenSSH 10.6p2 server. FileZilla was **not measured automatically**
(see §5). FTP was **not measured** (no local FTP server).

## Summary

| # | Finding | Impact | Recommendation |
|---|---------|--------|----------------|
| 1 | Upload takes 8 round trips per file (stat, lstat, open, write, close, **2 separate SETSTATs**, rename) | 1000 small files at 20 ms RTT: 28.0 s | **04-1.diff**: merge the SETSTATs → 24.5 s (**−12.4 %**), no difference locally |
| 2 | Single-file upload at 20 ms RTT is 4x slower than download (64 vs 243 MiB/s), 21 % slower than OpenSSH | large file upload, WAN | 04-2.diff (experimental, conditional): 16 concurrent writes → 76.6 MiB/s; adds a ~40 ms stall at 10 MiB locally |
| 3 | `fsync` per file on small-file download | 1000 files on btrfs 0.19 → 0.37 s; 21 % slower than OpenSSH | Do not change (integrity). Documented as a deliberate cost |
| 4 | Local 100 MB download is 19 % slower than OpenSSH (605 vs 746 MiB/s); XAXA uses ~91 % of one core | only on connections >600 MiB/s | Low priority; the russh side belongs to Agent 03 |
| 5 | XAXA is clearly faster than OpenSSH for folders/small files and high-latency downloads | — | Keep (6 workers + 32-read pipelining) |
| 6 | FTP: a single session lock is held for the whole transfer; no cancel/resume/folder support | not measured | Low priority, informational |

## 1. Environment and method

- Server: user-mode `/usr/bin/sshd -D` (127.0.0.1, temporary ed25519 keys, `Subsystem sftp
  /usr/lib/ssh/sftp-server`) — `benchmarks/transfer/sshd.sh`. All connections use the `chacha20-poly1305@openssh.com` cipher,
  no compression (server log, `results/04/ciphers.txt`: 311/311 connections).
- Data (`make-dataset.sh`): `rand-*` (urandom, incompressible), `zero-*` (compressible) 1/10/100 MiB;
  `small100` (100 files, 1–64 KiB, 3.3 MiB), `small1000` (1000 files, 30 MiB), `tree` (82 files, 3 levels, Unicode/space/
  quote/emoji names, 9.2 MiB). Data and targets are on tmpfs (no disk effect) — btrfs was measured separately (§4).
- **1 GiB files were not measured**: /tmp (tmpfs 16 GB) filled up with the build targets of other agents ("No space"); the data was deleted.
  100 MiB is enough to show the sustained rate (stdev < 3 %).
- XAXA side: `tests/e2e/bench.rs` (patches/04-0-bench-harness.diff). The connection and SFTP session are excluded from the measurement
  (the app also reuses an open session). After each transfer the target tree is compared with the source by SHA-256;
  **all 563 transfers under `results/04` have `sha256_ok: true`** (including the 423 in the tables) (summarize.py stops otherwise).
- Reference: **OpenSSH `sftp -b` (not FileZilla)** — `run_openssh.py`. A single ControlMaster connection; before each transfer
  a `pwd` round trip over the same path (channel + sftp-server startup, ~19 ms) is measured and subtracted (`secs_net`). CPU = sftp+ssh
  children + the ControlMaster process (encryption happens there).
- Latency: `delay_proxy.py` (python stdlib, 10 ms each way → RTT ≈ 20 ms, no bandwidth limit; `tc` needs root).
- All runs under `flock bench.lock`, tools interleaved (A, B, OpenSSH, A, B, ...). The machine was heavily loaded (load 8–34,
  other agents were building); tables show medians, min–max details are in the CSVs.
- The first run (`run1-cold-session.*`) included SFTP session setup in the first transfer and the OpenSSH connection time was noisy;
  **kept for the record only, not used in the tables**.

## 2. XAXA vs OpenSSH sftp — local (loopback, tmpfs), 5 rounds, median MiB/s

`results/04/local.{jsonl,csv}`. Times in ms. "XAXA" = v0.9.0, "p1" = 04-1.diff.

| Case | Dir | XAXA ms | p1 ms | OpenSSH ms (net) | XAXA MiB/s | OpenSSH MiB/s |
|---|---|---|---|---|---|---|
| rand-1M | ↑ | 7 | 7 | 2 | 137 | 435 |
| rand-1M | ↓ | 4 | 3 | 4 | 279 | 263 |
| rand-10M | ↑ | 38 | 39 | 71 | 265 | 141 |
| rand-10M | ↓ | 18 | 17 | 16 | 563 | 633 |
| rand-100M | ↑ | 175 | 175 | 163 | 570 | 612 |
| rand-100M | ↓ | 165 | 165 | 134 | 605 | 746 |
| zero-100M | ↑ | 170 | 170 | 148 | 590 | 675 |
| zero-100M | ↓ | 161 | 158 | 135 | 619 | 739 |
| small100 | ↑ | 21 | 20 | 22 | 159 | 146 |
| small100 | ↓ | 20 | 20 | 28 | 161 | 115 |
| small1000 | ↑ | 192 | 185 | 214 | 157 | 140 |
| small1000 | ↓ | 191 | 192 | 276 | 157 | 109 |
| tree | ↑ | 32 | 33 | 37 | 286 | 249 |
| tree | ↓ | 37 | 38 | 53 | 249 | 174 |

CPU (100 MiB): XAXA 0.13–0.15 s, OpenSSH 0.15–0.16 s (two processes). No rand/zero difference (compression is off, as expected).

## 3. 20 ms RTT (latency proxy), 3 rounds

`results/04/rtt20ms.{jsonl,csv}`.

| Case | Dir | XAXA s | p1 s | OpenSSH s (net) | XAXA / OpenSSH |
|---|---|---|---|---|---|
| rand-10M | ↑ | 0.308 | 0.287 | 0.217 | 1.42x slower |
| rand-10M | ↓ | 0.153 | 0.153 | 0.283 | 1.85x faster |
| rand-100M | ↑ | 1.553 (64 MiB/s) | 1.543 | 1.232 (81 MiB/s) | 1.26x slower |
| rand-100M | ↓ | 0.412 (243 MiB/s) | 0.407 | 1.270 (79 MiB/s) | 3.1x faster |
| small100 | ↑ | 2.870 | **2.521** | 6.361 | 2.2x faster |
| small100 | ↓ | 1.570 | 1.570 | 8.529 | 5.4x faster |
| small1000 | ↑ | 28.01 | **24.54** | 62.86 | 2.2x faster |
| small1000 | ↓ | 14.51 | 14.50 | 83.97 | 5.8x faster |
| tree | ↑ | 3.078 | **2.784** | 6.634 | 2.2x faster |
| tree | ↓ | 4.761 | 4.762 | 9.793 | 2.1x faster |

stdev < 0.03 s in all rows.

## 4. Findings (by importance)

### B1 — 8 round trips per file on small-file upload; the two SETSTATs can be merged (04-1.diff)

- Location: `src-tauri/src/sftp.rs` small-file worker ~1889–1916 and `upload_file` ~2367–2393; `write_target` 1047.
- Round trips (new file, from the code): `metadata` (stat, NoSuchFile) → `symlink_metadata` (broken-link check) → `open
  CREATE|EXCL` → write(s) → close → SETSTAT permissions → SETSTAT mtime → `posix_rename` = **8 round trips**. When overwriting an existing
  file it is 10 with `canonicalize` + uid/gid SETSTAT.
- Evidence: the model matches the measurement: 1000 files × 8 round trips × 20 ms / 6 workers = 26.7 s → measured 28.0 s; with 7 round trips 23.3 s → measured
  24.5 s. Download takes 4 round trips (open, fstat, read, EOF read; close is not awaited): 13.3 s model / 14.5 s measured.
- Recommendation (04-1.diff, `set_part_attrs`): permissions + uid/gid + atime/mtime in a single SETSTAT; if the server rejects it, fall back to the old three separate calls
  (behavior is the same on Windows/FAT servers; the OpenSSH sftp-server applies attributes one by one). Both upload paths
  and `sftp_remote_copy` (the same `upload_file`) are covered.
- Measured gain (20 ms RTT): small1000 ↑ 28.01 → 24.54 s (**−12.4 %**), small100 ↑ −12.2 %, tree ↑ −9.6 %, rand-10M ↑
  −7 %. Locally the difference is within noise (small1000 ↑ 192 → 185 ms). Download unchanged (expected).
- Risk: low. The SETSTAT order is left to the server (OpenSSH: chmod, utimes, chown). Integrity is unaffected (attributes only).
  Coordinator: verify with `cargo test --lib e2e -- --ignored` (sftp_chmod_and_modes, tree round trip);
  the e2e test suite was not run in this work, only the benchmark test (563 transfers, SHA-256 correct).
- Next step (not measured): `stat` and `lstat` can be sent concurrently; attributes can be pipelined with `fsetstat` before close
  → drops to 5–6 round trips per file.

### B2 — Large file upload is slow on WAN: the server's channel window + 8 concurrent writes (04-2.diff, experimental)

- Location: `sftp.rs:257-262` (`max_write_packet_len 262_144`, `max_concurrent_writes: 8`, `max_concurrent_reads: 32`);
  `ssh.rs:1295` client window 16 MiB.
- Root cause: on download the in-flight data is controlled by XAXA (32 × ~255 KiB ≈ 8 MiB, client window 16 MiB) → 243 MiB/s
  at 20 ms. On upload the in-flight data is 8 × 256 KiB = 2 MiB and is also limited by the **server's** session channel window
  (`CHAN_SES_WINDOW_DEFAULT` = 2 MiB in OpenSSH; from the source, could not be verified with logs in this environment). 2 MiB / 20 ms ≈ 95
  MiB/s upper bound; 8 large requests cannot keep the window continuously full → 64 MiB/s. OpenSSH sftp (more requests) gets 81 MiB/s.
- Evidence (`upload-window-rtt20ms.*`, 100 MiB ↑): 8 writes 63.5 MiB/s; **16 → 76.6**; 64 → 76.4; 64 × 32 KiB → 77.1.
  The plateau after 16 supports the ceiling being the server window.
- Side effect (`upload-window-local.*`, local): 100 MiB ↑ improves slightly (564 → 598 MiB/s) but **10 MiB ↑ goes 39 → 81 ms**
  (same at 16 and 64, 5 rounds, consistent); 1 MiB is unchanged. When the window overflows, a ~40 ms wait occurs once (matches the Linux delayed
  ACK/Nagle time; hypothesis, not proven).
- Recommendation: **do not merge** 04-2.diff as is; keep 8 until measured on a real LAN/WAN, or until the source of the 40 ms stall
  (russh window wait path) is found. The gain is only for large files + high latency (+20 %).

### B3 — fsync per file on small-file download (deliberate cost)

- Location: `sftp.rs` small-file worker `dst.sync_all()` (~1554) and the sequential path (~1693), followed by `rename`.
- Measurement (`btrfs-download.*`, target btrfs, 5 rounds): small1000 ↓ XAXA 0.374 s vs OpenSSH 0.308 s (no fsync); on tmpfs
  XAXA 0.191 s. So on btrfs about 0.18 s extra for 1000 files (~0.18 ms per file; fsync + real filesystem, not separated).
- Recommendation: do not change. `.part` + fsync + rename is the only safe way to avoid leaving a partial file at the target after a crash. No patch was
  proposed because of the integrity rule.

### B4 — Single-stream download is 19 % slower than OpenSSH locally

- 100 MiB ↓ 605 vs 746 MiB/s, ↑ 570 vs 612. XAXA CPU 0.15 s / 0.165 s wall ≈ 91 % of one core: CPU-bound in
  a single tokio pipeline (russh cipher + russh-sftp copies); OpenSSH does the encryption in a separate process.
- No practical impact (needs a network faster than 600 MiB/s). russh/opt-level topics belong to Agents 03/08; no patch here.

### B5 — Strengths (should not be changed)

- Read pipelining (32 requests, the real read size is probed on the first request), 16 MiB client window: download at 20 ms is
  3.1 times OpenSSH's.
- Files ≤1 MiB in folders run in parallel with 6 workers (`FOLDER_WORKERS`): 2.2–5.8 times faster for small files at 20 ms.
- Progress events at most once per 100 ms (`Progress::add`, `add_shared_progress`): no visible cost on the hot path.
- Queue-level concurrency: `settings.transferParallel` default 2 (1–10), all sharing a single SFTP channel.

### B6 — Resume verification (informational, low priority)

- If a `.part` record exists, resume uses only length + mtime (no data is re-read over the network).
- If there is no `.part` but a partial file exists at the target, `copy_prefix` (2216) **re-reads the whole prefix from the remote side** and compares it byte
  by byte: safe but saves no network (the prefix is read twice). There is no recommendation, since the only way to shorten it without reducing integrity
  is a server-side digest (`check-file` does not exist in OpenSSH).

### B7 — FTP (static review, not measured)

- `ftp.rs:33` 64 KiB chunks, with `tokio::fs`; sufficient for TCP. Progress 100 ms.
- `ftp_download`/`ftp_upload` (1035–1080) hold the session `AsyncMutex` until the transfer finishes: listing/a second transfer
  on the same connection waits (FileZilla opens an extra connection for transfers). Cancel, pause, resume, folders and
  `OP_TIMEOUT` are missing in transfers; no `fsync` on download (inconsistent with SFTP), the `.xaxa-part-<id>` name is predictable and
  is opened with `File::create` (no `create_new` + 0600 as in SFTP).
- No local FTP server (vsftpd/pyftpdlib) is installed; by rule no server was written with stdlib → speed was not measured.

## 5. FileZilla

- FileZilla 3.72.1 GUI; no reliable automation under Wayland, and since `fzsftp` is not available as a separate package it cannot be driven from the
  command line. **No FileZilla number was measured or estimated.**
- A manually repeatable procedure with the same server/data/SHA-256 verification and the same JSON fields:
  `benchmarks/filezilla/PROCEDURE.md` (with a separate `XDG_CONFIG_HOME` and a separate ssh-agent; does not touch the user's settings;
  the integrity commands were tried in this work on a fake download folder and caught the corrupted file).

## 6. Files

- Scripts in `benchmarks/transfer/`: `sshd.sh`, `make-dataset.sh`, `run-xaxa.sh`, `run_openssh.py`, `compare.sh`,
  `delay_proxy.py`, `summarize.py`.
- Results in `benchmarks/results/04/`: `local.*`, `rtt20ms.*`, `btrfs-download.*`, `upload-window-{local,rtt20ms}.*`,
  `ciphers.txt`, `run1-cold-session.*` (not used in the tables).
- Patches in `benchmarks/findings/patches/`: `04-0-bench-harness.diff` (benchmark test; `tests/e2e/mod.rs` + `bench.rs`),
  `04-1.diff` (merged SETSTAT, recommended), `04-2-upload-window.diff` (experimental, conditional).
- To rerun: apply 04-0 → `CARGO_TARGET_DIR=... cargo test --release --lib --no-run` → `sshd.sh start` →
  `compare.sh 5 <cases> out.jsonl x:xaxa:<binary> o:openssh-sftp` (for latency use `PORT=<proxy port>`).

## Not measured

1 GiB files (tmpfs full), FTP, FileZilla, real WAN (only an artificial 20 ms), `internal-sftp`, parallel queue
(`transferParallel` > 1), rate limiter, resume path timing, server-side CPU.
