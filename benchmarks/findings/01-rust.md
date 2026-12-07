# Agent 01 — Rust hot paths (src-tauri/src)

Baseline: v0.9.0 (d0270e3). Source was not modified; suggestions are in `patches/01-*.diff` (`git apply --check` passes at the worktree root).
Measurements: `benchmarks/results/01/`, scripts in `benchmarks/rust-ipc/`. All timing measurements ran under `flock bench.lock`, A/B interleaved (ABABAB).
The measured binaries are **debug** test binaries (cargo test, separate CARGO_TARGET_DIR); release was not measured.

## How binary data crosses IPC (summary)

| Path | Transport | Note |
|---|---|---|
| Terminal output (local/ssh/telnet/serial) | `tauri::ipc::Channel` + `InvokeResponseBody::Raw(Vec<u8>)` | NOT a JSON array. But Tauri 2.13 `channel.rs:302-318`: <1024 B → byte array converted to JSON text (`[27,91,...]`) and sent via `webview.eval`; ≥1024 B → queued + `eval` + a separate `fetch` from JS (ipc protocol). **Every message costs at least one main-thread eval.** Cost scales with message count. |
| Terminal input `term_write` | JSON `String` | Small per keystroke; not a problem. |
| `sftp_read_bytes` (preview) | up to 5 MiB base64 `String` → JSON | 33% growth + JSON escaping; the frontend builds a `data:` URL directly. Low priority. |
| Transfer progress | `emit("transfer-progress")` at most every 100 ms | Fine. |
| Directory listings | `Vec<FileEntry>` JSON | One lstat per entry (local) / readdir attrs (SFTP); fine. |

## Findings (by severity)

### 1. Local PTY output is not coalesced: every `read()` is a separate IPC message — HIGH
- **Where:** `src-tauri/src/local.rs:498-516` (reader thread), same pattern in `serial.rs:120-135`, `telnet.rs:390-420`.
- **Problem:** Linux PTY reads return line/write-sized chunks (median 122–244 B). Each read does `on_data.send(Raw(...))` → one `eval` (mostly JSON array text since most are <1 KiB). The SSH reader (`shell_reader` in `ssh.rs`) already coalesces at 8 ms / 64 KiB; the local path does not.
- **Evidence (real code, MockRuntime channel, `cat` of 67.8 MB base64 text, 3 rounds):**
  `results/01/pty_messages_ab.txt` — baseline **186 225 / 200 088 / 187 079 messages**, patch **1 031 messages** (every round); byte count identical (67 777 859). ≈ **185× fewer IPC messages**.
  Python PTY measurement (`rust-ipc/pty_chunks.py`, `results/01/pty_chunks_*.jsonl`): `cat` 94k–212k reads, `find` 27k reads / 5.6 MB, `fold` 110k–298k reads; 93–99% of reads are <1 KiB (JSON array + eval path).
- **Not measured:** the per-message eval/fetch cost on the WebKitGTK side was not measured in this environment (needs a real window; should be combined with the frontend agents' flood measurement). Rust process CPU (MockRuntime, debug): baseline 27–30 ticks, patch 54–59 ticks (10 ms ticks) → the patch costs ~0.3 s/67 MB of extra CPU on the Rust side (extra thread, channel, copy); wall time is the same (362–412 ms vs 382–422 ms). The per-message cost in a real webview is far higher than this, so a net gain is expected but **not measured end to end**.
- **Suggestion:** `patches/01-1.diff` — `term::forward_coalesced` (std thread + `recv_timeout`): when idle, the first chunk goes out **immediately**; while a stream is running, one message per 8 ms or 64 KiB at most. Reader → bounded `sync_channel(256)` → coalescer; `session_log::tee` moved to the coalesced chunk (see finding 3). `done_rx` now arrives after the coalescer has drained (remaining output is sent before `term-exit`).
- **Risk:** low-medium. A new thread per session. When the webview channel closes, the coalescer calls `close()` and the reader exits on EOF/error. The same helper can be wired into serial/telnet with one line (not in the patch; serial speeds are low, so low priority).
- **Test:** `term::tests::coalesces_bursts_without_delaying_idle_output` (no delay when idle, order/content preserved, a large buffer does not wait, send=false stops). `term::`, `local::`, `session_log::` tests: 46 passed. `cargo clippy --lib --tests` clean, rustfmt clean.

### 2. SSH key echo is always delayed by ~8 ms — HIGH (latency)
- **Where:** `ssh.rs:2027-2096` `shell_reader`.
- **Root cause:** The first data byte starts an 8 ms timer; with an empty buffer and an idle session, data is still held for 8 ms. In interactive typing every echo gets +8 ms (half a frame at 60 Hz).
- **Evidence (e2e in-process SSH server, 200 keystrokes × 3 rounds, `results/01/ssh_echo_ab.txt`):** echo median: baseline **9 332 µs** (same in all 3 rounds; min 8 241), patch **250–256 µs** (p90 ≤275 µs, max 6.2–7.4 ms). ≈ **9 ms gain per keystroke**.
- **Suggestion:** `patches/01-1.diff` — leading-edge flush: if ≥8 ms have passed since the last send, send immediately; while a stream is running, keep the old 8 ms / 64 KiB behavior (`sleep_until(last+8ms)`) and the cap of at most ~125 messages per second. The constants are shared in `term`.
- **Risk:** low. For bulk output, at most 1 extra message per idle→stream transition.

### 3. Session log queue is bounded by chunk count; data can be dropped on local PTY — MEDIUM
- **Where:** `session_log.rs:57-75` (`tee`: global `LOGS` lock + `to_vec` + `sync_channel(512)` on every chunk).
- **Problem:** The limit is a chunk count (512), not bytes. When the local PTY produces 100k+ small chunks per second (finding 1) and the writer falls behind for a moment, the queue fills and the log gets `[xaxa: N bytes dropped]`; also every small chunk costs a lock + an allocation.
- **Evidence:** Static; the drop count was **not measured**. The chunk count measurement is in finding 1.
- **Suggestion:** the 01-1 patch calls `tee` with coalesced chunks (≈185× fewer calls). No further change needed. `write_chunk` allocates a `Vec` per chunk when stripping ANSI (`session_log.rs:46`) — could be reused, low priority.

### 4. 1 MiB zeroed buffer per small file in SFTP folder transfer — LOW-MEDIUM
- **Where:** `sftp.rs:1540` (download), `sftp.rs:1875` (upload); `vec![0u8; CHUNK]` for files with `size <= FOLDER_SMALL_MAX (1 MiB)`.
- **Evidence:** `rust-ipc/alloc_chunk.rs`, 6 threads, release (`rustc -O`): 1 MiB per file **1.42–1.46 µs**, 64 KiB 0.10 µs, 8 KiB 0.02 µs (`results/01/alloc_chunk.jsonl`, 5 rounds). ≈15 ms for 10 000 files; small compared to network RTTs. Memory: 6 workers × 1 MiB peak.
- **Suggestion:** `patches/01-2.diff` — `vec![0u8; (size as usize).clamp(8 * 1024, CHUNK)]`. No risk (the read loop runs until EOF).

### 5. Unnecessary SFTP round trips per small file — MEDIUM (on high-latency links)
- **Where:** Download `sftp.rs:1534-1537`: `src.metadata()` (fstat) after `open` — readdir already provided mtime/perm (the plan only keeps the size). Upload `sftp.rs:1886-1912`: **three separate** `set_metadata` calls for perms, uid/gid, mtime; plus `write_target` (stat + realpath if it exists).
- **Impact (calculated, not measured):** download ≈4 RTT/file (open, fstat, read, close) → dropping fstat saves 25%; upload ≈8 RTT/file → merging perms+mtime into one SETSTAT saves 1 RTT. With 6 workers, 50 ms RTT and 10k files, the download saving is on the order of 10k×50ms/6 ≈ 83 s (theoretical).
- **Risk:** if fstat is skipped, the mtime stays stale for a file that changed between planning and opening; when perms+mtime are merged, on some servers a chmod failure can also drop the mtime (OpenSSH applies each field separately). No patch written: behavior change, coordinator's decision.

### 6. `fsync` (`sync_all`) per small file — INFO
- `sftp.rs:1558`, sequential path `:1683`. Every file is fsynced in folder download; can be noticeable on btrfs with thousands of files. Deliberate for data integrity (before rename). **Not recommended** to change, not measured.

### 7. 8 KiB copy buffers in port forwarding — LOW
- `forward.rs:558`, `:655` `copy_bidirectional` (tokio default 8 KiB). `copy_bidirectional_with_sizes(.., 64*1024, 64*1024)` would fill SSH packets (32 KiB max). Not measured.

### 8. Other (low / no issue)
- `sftp_read_bytes` (`sftp.rs:733`): up to 5 MiB base64 JSON; `tauri::ipc::Response` + Blob URL would remove the 33% growth and JSON escaping; requires a frontend change.
- FTP transfer uses a 64 KiB buffer (`ftp.rs:33`), tokio fs hops to the blocking pool on every write; negligible below 1 Gbps, not measured.
- `external_edit::hash_file` is byte-by-byte FNV with 16 KiB reads; only runs on change (mtime/len) — fine.
- SFTP read/write pipeline: russh-sftp 4.0 has 32 concurrent reads / 8 writes, 256 KiB packets; SSH window 16 MiB — well tuned.
- The SSH reader allocates `Vec::with_capacity(64 KiB)` on every flush; below the malloc threshold, negligible.
- `vault`: the key is cached in `Sealer`, no per-record Argon2 — fine.

## Patches
- `patches/01-1.diff`: `term.rs` (`forward_coalesced`, shared constants, test), `local.rs` (reader + coalescer), `ssh.rs` (leading-edge flush). +115/−11.
- `patches/01-2.diff`: `sftp.rs` small-file buffer size. 2 lines.

## Reproduction
- `python3 benchmarks/rust-ipc/pty_chunks.py 50` / `... 0 cat <file>`
- `rustc -O benchmarks/rust-ipc/alloc_chunk.rs -o <out> && <out>`
- A/B tests: `bench_pty_messages` (local.rs tests::pty) and `bench_echo_latency` (tests/e2e/conn.rs) existed only in the measurement copies (not part of the patch); their text is in `benchmarks/rust-ipc/bench01_local.rs.txt`, `bench01_conn.rs.txt`. E2E was run with `xvfb-run`.
