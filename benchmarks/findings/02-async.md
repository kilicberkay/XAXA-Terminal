# 02 — Tokio / async / concurrency audit

Baseline: v0.9.0 (d0270e3). Scope: tasks, channels, locks, timers and event emission rates in `src-tauri/src`.
Method: static reading + small measurements (python3 stdlib) + `cargo check --lib --tests` and the relevant unit tests for the patches.

Important context (verified against the Tauri 2.13 source):
- `#[tauri::command]` + sync `fn` → runs on the **main (UI) thread**.
- `#[tauri::command(async)]` + sync `fn` → runs on a **tokio worker** via `async_runtime::spawn` (not spawn_blocking).
- `Channel::send(Raw)` does a `webview.eval` for every message; payloads under 1024 bytes are embedded in the eval as a JSON number array,
  larger ones need an extra `fetch` IPC round (`tauri-2.13.0/src/ipc/channel.rs:293-330`).

## Summary table

| # | Severity | Where | Problem | Patch |
|---|------|-------|---------|-------|
| 1 | High | local.rs:498-517 | Local PTY output is not coalesced; every `read()` is a separate IPC message | 02-1.diff |
| 2 | Medium | ftp.rs:684-704, 753-760, 905+ | No timeout/cancel on the FTP data connection; a stuck transfer holds the session lock forever | 02-3.diff |
| 3 | Medium | ssh.rs:2024-2088 (shell_reader) | No backpressure to the webview; memory can grow without bound on fast streams | none (suggestion) |
| 4 | Medium-low | vault.rs:928-931 (+ profiles.rs:367-425) | Sync vault commands wait for the vault Mutex on the main thread / a tokio worker during Argon2 and fsync | 02-4.diff |
| 5 | Low-medium | sftp.rs:1610, 1975 | `persist_parts()` on every file in the sequential transfer loop (sync std::fs, on a tokio worker) | 02-2.diff |
| 6 | Low-medium | sftp.rs:1505-1566, 1827-1900 | Folder transfer spawns tasks for all small files up front (semaphore is inside the task) | none (suggestion) |
| 7 | Low | forward.rs:558, 655; ssh.rs:617, 661 | `copy_bidirectional` with an 8 KiB buffer; forwarding throughput may be limited | none (not measured) |
| 8 | Low | sftp.rs:1622, 1988, 2149 | Unthrottled `transfer-progress` emit for every file skipped on resume | none |
| 9 | Info | various | Periodic idle work: no busy loops (list below) | — |

---

## 1. Local PTY output is not coalesced — local.rs:498-517 (High)

**Problem.** The reader thread sends every `reader.read()` result directly with `on_data.send(Raw(...))`. The SSH reader
(ssh.rs:2024-2088) coalesces at 8 ms / 64 KiB for the same job; the local terminal does not. Telnet (telnet.rs:387-405) and the serial port
(serial.rs:121-140) follow the same pattern, but their impact is small because data rates/TCP reads are larger there.

**Root cause.** Linux PTY reads return small chunks regardless of buffer size (N_TTY line discipline).
In Tauri, every chunk under 1 KiB becomes `webview.eval("...new Uint8Array([1,2,3,...])...")`: JS parsing and
number array construction on the main thread. This cost comes before xterm.js itself and is entirely unnecessary.

**Measurement** (`benchmarks/async/pty_chunks.py`, `head -c 50000000 /dev/zero | base64 -w 120` = 67.8 MB, 64 KiB read buffer,
under bench.lock, raw data in `benchmarks/results/02/pty_chunks.jsonl`):

| Mode | IPC messages (3 runs) | Average chunk |
|-----|---------------------|----------------|
| Current (uncoalesced) | 293 703 / 289 823 / 267 479 (median 289 823) | 231–253 B (median chunk 244 B) |
| 02-1.diff behavior (8 ms / 64 KiB) | 1 031 / 1 031 / 1 031 | 65 740 B |

An earlier (unlocked, noisy) first measurement also showed 83 565 – 259 914 reads in uncoalesced mode, with an average of 260–811 bytes (median 244–486);
that is, most messages fall onto the 1 KiB "embed in eval" path. (Agent 01 measures the same issue under `benchmarks/rust-ipc/`.)

**Suggestion / patch 02-1.diff.** The reader thread puts chunks into a bounded `sync_channel(64)` queue; a second thread
uses `coalesce()` to gather for up to 8 ms after the first chunk or up to 64 KiB, and sends a single message (same constants as SSH). Measured: the message count drops ~281× (289 823 → 1 031); total time unchanged (uncoalesced 0.67–0.76 s, coalesced 0.67–0.70 s; ABAB, under bench.lock).
Side benefit: since the queue is bounded, if webview sending falls behind the reader blocks → the PTY fills → the shell slows down (real backpressure; absent in the current code). `done_tx` moved to the collector thread: the waiter still calls `finished` after the remaining output has been sent.

**Risk.** Up to 8 ms of added delay for interactive echo (SSH already has this). The window does not return before filling after the first chunk;
it can be lowered to 2–4 ms if needed. Verification: `local::tests::coalesce_batches_until_window_or_max` (new) and the existing real
PTY tests (`local::tests::pty::*`, 6 tests) passed on the patched code.

## 2. No timeout or cancel in FTP transfers — ftp.rs (Medium)

**Problem.** `download_from` (ftp.rs:684-704) and `upload_to` (ftp.rs:740-760) read/write the data connection without a timeout.
The transfer command (ftp.rs:1049-1053, 1075-1079) holds the session's `AsyncMutex` for the whole transfer. All other FTP commands
(`ftp_home` ftp.rs:905, list, etc.) wait for the lock **outside** `OP_TIMEOUT`. If the data connection hangs (NAT timeout, server
unresponsive), the transfer task and its socket live forever, and listing and operations on the same connection hang too. `ftp_disconnect`
gives up after 5 s but the task and socket still leak. Since FTP transfers are not registered in `SftpState.transfers`,
`transfer_cancel` is also ineffective (the UI calls it without queueing in FileManager.svelte:359-360).

**Patch 02-3.diff.** Every data read/write is bound to the `OP_TIMEOUT` (30 s) timeout via `stalled()`: with no progress, an error is raised,
the existing error path (abort + .part deletion) runs, and the lock is released. Remaining risk: `stream.abort()` on the error path
can still wait if the control connection is dead too. Full cancel support (transfers registry + state flag) is a separate, larger piece of work.

## 3. No webview backpressure on SSH terminal output — ssh.rs:2024-2088 (Medium, no patch)

`shell_reader` always drains the russh channel and `Channel::send` always succeeds (the eval queue is unbounded).
In a stream like `cat big_file` / `yes`, if the data rate exceeds the xterm.js parse rate, data piles up in Tauri's channel store
and the eval queue; the 16 MiB SSH window (ssh.rs:1296) does not slow the server either. Memory growth was **not measured**
(needs a release binary + a display). Suggestion: the xterm.js flow-control pattern — the frontend acknowledges the number of processed
bytes via the `write(data, cb)` callback, and the Rust side pauses reading with `r.wait()` once the unacknowledged bytes exceed a threshold (e.g. 1–4 MiB); when the russh
window fills up, the server slows down. No patch written because it is a cross-layer change.

## 4. The vault Mutex can block the main thread / tokio workers — vault.rs (Medium-low)

- `vault_location_get` (vault.rs:928-931) is a sync command → takes the `vault()` Mutex on the main thread. `vault_unlock`,
  `vault_create` and password change hold the same Mutex for the duration of Argon2 (m=64 MiB, t=3; vault.rs:63-67)
  (with_fail_delay, vault.rs:1068-1080). If the settings page is opened meanwhile, the UI freezes for the KDF duration. The Argon2 time
  was **not measured** on this machine.
- `profiles.rs:367-425` (`totp_*`, `profile_*`, `secret_*`, `profiles_list`) and `vault.rs:2573-2580` are `#[tauri::command(async)]`
  sync functions → they wait for the Mutex on a tokio worker and do two `write_atomic` calls inside `update` (write+fsync+rename+directory
  fsync, vault.rs:340-370). Measurement (`benchmarks/async/fsync_cost.py`, btrfs /home, 64 KiB, 30 repetitions):
  **median 4.22 ms, min 2.61, max 8.72, stdev 1.79** (`benchmarks/results/02/fsync_cost.json`). The worker is blocked for this time plus any KDF wait;
  since a task in tokio's LIFO slot cannot be stolen, the terminal reader on that worker may be delayed.
- **Patch 02-4.diff**: `vault_location_get` → `async fn` + `spawn_blocking` (same pattern as vault_status); `.await` added to the
  call in the e2e test. Suggestion for the profiles.rs commands: the same pattern (`spawn_blocking`); no patch written because the command
  signatures and the e2e tests (mod.rs around 1300-1320 calls them directly) would have to change together.

## 5. `persist_parts()` on every file — sftp.rs:1610, 1975 (Low-medium)

The sequential download/upload loop calls `st.persist_parts()` on every file, even if the parts record did not change: a
sync `std::fs::write` + `rename` on a tokio worker (`remove_file` if the record is empty). When the rate limit is on, folder transfer falls entirely
onto the sequential path (sftp.rs:1490-1497), so thousands of files mean thousands of sync file operations. The remote-to-remote path (sftp.rs:2134)
already guards with `if saved.is_some()`. **Patch 02-2.diff**: the same condition was added in two places (no write if the record did not change).
The gain was **not measured**; it saves a few syscalls per file (tens of µs).

## 6. Tasks are created up front in folder transfer — sftp.rs:1505-1566, 1827-1900 (Low-medium, no patch)

`for ... { set.spawn(async move { let _permit = sem.acquire().await ...` — since the semaphore is acquired inside the task, N small
files mean N tasks (each with a full future-sized stack allocation + path copies) are created immediately. For a folder of 100k files,
the memory peak is proportional to the future size; **not measured**. Suggestion: `sem.clone().acquire_owned().await` in the loop, before `spawn`;
however, for the loop to also stop at the first error, the tasks would have to set `batch_abort` themselves (currently only
the join loop sets it). Related note (for the I/O agent): `dst.sync_all()` per small file (sftp.rs:1554) may be the dominant cost in multi-file
downloads.

## 7. `copy_bidirectional` 8 KiB buffer — forward.rs:558, 655; ssh.rs:617, 661 (Low)

Tokio's `copy_bidirectional` uses an 8 KiB buffer by default; every write becomes a separate SSH data message. For high-bandwidth
-L/-R forwarding, `copy_bidirectional_with_sizes(.., 64 KiB, 64 KiB)` (available since tokio ≥1.39, locked version 1.53/1.54)
could be tried. The gain was **not measured**; not recommended without an A/B run against the e2e `ports.rs` server.

## 8. Unthrottled progress events on resume — sftp.rs:1622, 1988, 2149 (Low)

On resume, every file skipped as "already complete" calls `prog.emit()` (the 100 ms throttle is inside `add()`, `emit()` is direct).
A 10k-file resume produces 10k `transfer-progress` events. Suggestion: a throttled path like `prog.add(0, ..)` in these three places. Low priority.

## 9. Idle periodic work and task lifetime (info)

No busy loops were **found**. Periodic wakeups:
- russh keepalive 30 s/connection (ssh.rs:35, 1255-1259) — negligible.
- Server status: the frontend calls `ssh_stats` every 5 s (ServerStats.svelte:10, 69), only while the tab is active **and** the document is visible;
  each call opens a new exec channel + ~10 processes on the remote (stats.rs:24-30). A new request does not start before the previous one finishes; each step has a 5 s
  timeout. Local CPU impact is small; on the remote server there is a fork cost every 5 s.
- External edit: 1 Hz `metadata` per edited file (external_edit.rs:21, 572); hashing only on change.
- Serial port: 200 ms read timeout (serial.rs:15) → 5 Hz wakeup per open port (needed for the close flag).
- Rate limiter: only when a limit is set and while waiting, in slices of ≤200 ms (sftp.rs:151-159).
- Frontend: App.svelte:68 10 s lock timer; TerminalPane.svelte:358 500 ms only for the reconnect counter.
Idle CPU measurement with a release binary was **not done** (needs a display + a binary).

Task/socket lifetime: on SSH close, `close_conn` (ssh.rs:732-745) cleans up SFTP, forwarding, stats and edits;
the local forwarding listener drops the JoinSet (with its connection tasks) via `abort` (forward.rs:197-210, 494). Remote
forwarding tasks listen on the `cancel` watch (ssh.rs:615-619). The agent forwarding task (ssh.rs:649-662) does not listen for cancel but the
channel closes with the session. The interactive-login wait has `AUTH_TIMEOUT`. A leak was seen only in FTP (finding 2).
Small note: `close_conn` → `external_edit::drop_conn` → `remove_dir_all` (external_edit.rs:117) runs synchronously inside the russh `disconnected`
handler (async); the temp folder is small, low priority.

Unbounded channels: there is no `unbounded_channel` in production code (only telnet.rs:760 in a test). Terminal write channels are bounded
(ssh 1024, telnet `WRITE_QUEUE_CAP`, local/serial `sync_channel(1024)`), and return `err.term.busy` when full. The session log queue is 512;
when full, bytes are dropped and a marker is written to the file (session_log.rs:66-74) — it does not block the reader, which is the right design.

## Patches

`benchmarks/findings/patches/` (`git apply` relative to the worktree root; all four together passed `git apply --check`):
- `02-1.diff` local.rs — PTY output coalescing + bounded queue + unit test.
- `02-2.diff` sftp.rs — `persist_parts` only when the record changes.
- `02-3.diff` ftp.rs — data connection read/write `OP_TIMEOUT`.
- `02-4.diff` vault.rs + tests/e2e/mod.rs — `vault_location_get` taken off the main thread.

Verification (patched copy; since /tmp filled up, the first build failed with "No space", it was re-run with a separate target under ~/.cache and the target was deleted afterwards): `cargo check --lib --tests` clean (no warnings);
`cargo test --lib -- local:: ftp:: vault:: sftp:: session_log::` → 97 passed, 0 failed (including real PTY tests).
e2e (`--ignored`, needs a display) was not run.

## Scripts and raw data
- `benchmarks/async/pty_chunks.py [--coalesce] <bytes> [command..]` → `benchmarks/results/02/pty_chunks.jsonl`
- `benchmarks/async/fsync_cost.py <directory> [size] [repetitions]` → `benchmarks/results/02/fsync_cost.json`
