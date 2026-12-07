# Optimization report (0.9.1)

Branch `release/0.9.1`, base `d0270e3` (v0.9.0). Codex's bug fixes are in commit `b40ecc7` ([bug report](BUG_HUNT_REPORT.md)). This report covers the later performance and simplification changes. Measurement method is in the [benchmark report](BENCHMARK_REPORT.md).

## Accepted changes

### 1. Coalescing local terminal output
- **Module:** `term.rs` (`forward_coalesced`), `local.rs`
- **Problem:** Every PTY read was a separate IPC message, ~240 bytes on average. 67.8 MB of output meant 186,000–294,000 messages. In Tauri each message means an `eval` on the main thread; data under 1 KiB is converted to a JSON number array.
- **Root cause:** The SSH reader had 8 ms / 64 KiB coalescing; the local PTY did not.
- **Fix:** The reader thread writes chunks into a bounded queue. A second thread merges them:
  - The first chunk that arrives while idle goes out without waiting; while the stream continues, one message is sent at most every 8 ms or 64 KiB.
  - Chunks that pile up in the queue while sending is slow are taken into the same message.
- **Measured:**
  - Message count: ~190,000 → 1,031 for 67.8 MB.
  - `seq 1 5000000`, recovery: 12.6 s → 3.9 s.
  - `seq 1 5000000`, peak total memory: 1.9 GB → 680 MB.
  - `seq 1 5000000`, CPU: 27 s → 4.4–4.9 s.
- **Test:** `term::tests::coalesces_bursts_without_delaying_idle_output`
- **Trade-off:** One extra thread per open tab.

### 2. Ack-based flow control for the local terminal
- **Module:** `term.rs` (`Flow`, `term_ack`), `local.rs`, `TerminalPane.svelte`, `api.ts`, `lib.rs`
- **Problem:** With fast output the backend did not wait for the webview. When xterm's 50 MB write buffer was exceeded, chunks were silently dropped. `yes | head -c 200M` did not finish in 15 minutes, 5 million chunks were lost, and the webview grew to 8.9 GB of memory.
- **Fix:**
  - The frontend reports the bytes xterm has processed via `term_ack`, in 128 KiB steps.
  - The local PTY reader waits when unacknowledged data exceeds 4 MiB. If no ack arrives it continues after 2 s, so the terminal does not freeze.
  - At PTY EOF the terminal is not considered finished until the queued output has reached the screen.
  - `term_ack` is on the locked-vault allowlist: sessions keep flowing behind the lock screen, and the ack leaks no information.
- **Measured (05, 07; integration binary):**

  | Scenario | v0.9.0 | 0.9.1 |
  | --- | --- | --- |
  | `yes \| head -c 200M` | did not finish (900 s), 5,029,639 chunks dropped | 32–34 s, 0 chunks dropped |
  | Same scenario, peak memory (webview / app) | 8.9 GB / 4.6 GB | 605 MiB / 198 MiB |
  | `seq 1 2000000`, foreground | 4,214 ms | 947 ms |
  | `seq 1 2000000`, background tab | 7,277 ms | 994 ms |

- **Tests:**
  - `term::tests::flow_blocks_over_budget_until_ack_or_close`
  - `local::tests::pty::pty_exit_after_large_output_keeps_order`
  - `TerminalPane.test.ts`: "flow control"
  - `api.test.ts`
- **Trade-off:** The shell itself finishes later (1.6 → 2.1 s) because output now flows at screen speed. The finish time the user notices became 3× shorter.
- **Known limit:** The ordering test did not turn red without the fix; there is no red-green proof for the fix.

### 3. Sending SSH keystroke echo without waiting
- **Module:** `ssh.rs` (`shell_reader`)
- **Problem:** Even the first chunk to arrive while idle waited for the 8 ms timer.
- **Fix:** If 8 ms have passed since the last send, the chunk is sent immediately. Coalescing while the stream continues is unchanged.
- **Measured:**
  - Echo (in-process server): 9.3 ms → 0.25 ms.
  - Echo (russh copy): 9.1 ms → 0.01 ms.
  - PTY bulk transfer: 117 → 120 MB/s (unchanged).

### 4. 256 KiB packets on the ProxyJump hop session
- **Module:** `ssh.rs` (`client::Config`)
- **Problem:** Inner session packets were split in two at the hop session's 32 KiB limit.
- **Fix:** `maximum_packet_size` became 256 KiB on the hop session only. Encryption and host verification are unchanged.
- **Measured (5 runs each, ABAB):**
  - 32 KiB (baseline): 393 MB/s.
  - 65535: 336 MB/s (no gain).
  - 256 KiB: 608 MB/s (+55%).
  - OpenSSH: 572 MB/s.
  - Byte counts exact in every run.
- **Trade-off:** russh writes an `error!` log for values above 65535; it is not visible because the app has no logger installed.

### 5. Lazy loading of non-English languages
- **Module:** `i18n.svelte.ts`, `main.ts`, `src/locales/*/index.ts`
- **Problem:** The dictionaries of 10 languages (~700 kB) were loaded at startup.
- **Fix:**
  - English stays in the bundle; the selected language is awaited before first paint, so text does not jump from English to the language.
  - Other languages are loaded as one chunk per language when selected.
  - If a new language is missing its `index.ts`, `i18n.test.ts` catches it.
  - If a language fails to load, the app opens in English.
- **Measured:**
  - Startup JS: 1,704 kB → 1,057 kB.
  - DOMContentLoaded: 69 → 41 ms.
  - UI ready, cold: 320 → 297 ms.
  - UI ready, warm: 284 → 259 ms.
  - Note: this measurement was taken with agent 08's equivalent patch (that patch had 35 files per language).
- **Trade-off:** Release binary 13,894,968 → 14,071,744 bytes (+1.3%; includes Codex's additions). One chunk per language was chosen; a per-file lazy glob produced 315 front chunks of 50 bytes each.

### 6. SFTP small-file improvements
- **Module:** `sftp.rs`
- **Changes:**
  - The zeroed 1 MiB buffer allocated per small file now scales with the file size (8 KiB – 1 MiB).
  - An unchanged resume record is no longer rewritten to disk for every file.
- **Measured:**
  - Buffer: 1.44 µs per file (~15 ms over 10,000 files).
  - Record write: vault write median 4.2 ms. The synchronous per-file disk write in folder transfers is gone; the gain was not measured directly.

### 6b. Combined SETSTAT in SFTP upload
- **Module:** `sftp.rs` (`set_part_attrs`)
- **Problem:** In small-file upload each file made 8 round trips; permissions and time were sent as two separate requests.
- **Fix:** Permissions, owner and time are sent in one request. If the server rejects it, the old separate requests are tried.
- **Measured (20 ms RTT, 3 rounds):** 1000 files 28.01 → 24.54 s (−12.4%); 100 files −12.2%; folder tree −9.6%. No difference locally.
- **Test:** `sftp_upload_sets_attrs_even_when_combined_setstat_is_rejected` (red without the fallback path).

### 7. Calls that block the main thread and tokio workers
- **Module:** `vault.rs`, `fs_local.rs`
- **Changes:**
  - `vault_location_get` runs on a separate thread: the UI does not freeze while Argon2 holds the vault lock.
  - Local file commands run via `spawn_blocking` (RUST-05): an unresponsive network disk no longer locks a tokio worker and stalls SSH/SFTP.
- **Test:** `fs_local::tests::commands_run_on_blocking_pool`

## Rejected or reverted changes

| Proposal | Reason |
| --- | --- |
| Flow-control wait in the SSH reader | russh 0.65.4 holds up the connection's single loop while sending to the channel queue (`client/encrypted.rs:619`). If the reader waits, SFTP, tunnels and other shells on the same connection stop too. Found by agent 12 and removed. Backpressure on SSH remains an open risk. |
| Release profile `opt-level=3` / `lto="thin"` | The binary grew +34% / +21%; no gain in startup or terminal measurements. |
| `$state.raw` instead of `$state` (FilePane) | 119.0 and 117.3 ms on 50,000 entries; the difference is within noise. |
| `MALLOC_ARENA_MAX=2` | Does not lower peak memory. |
| SFTP read pipeline change | Already 32 requests; 3.1× OpenSSH on a high-latency download. |
| 16 concurrent SFTP writes | +20% on a high-latency large upload, but adds ~40 ms to a 10 MiB local upload; cause not found. |
| Removing `fsync` in small-file download | It prevents half-written files after a crash; the ~0.18 s cost per 1000 files on btrfs was accepted. |
| Lazy loading of SettingsDialog / TextEditor / xterm | Estimated gain 1–5 ms, requires a flow change. |
| Window background color (blank window ~170 ms) | The theme can be light or dark, so a single color gives a reversed flash in one of the two themes. |

## Open risks

- **No webview backpressure on SSH.** With very fast SSH output the webview memory can grow; xterm may drop chunks at the 50 MB limit (same behavior as v0.9.0). The proper fix is per-channel window control in russh or a separately buffered reader.
- **Drift in flow acknowledgement.** If the ack counter drifts the terminal does not freeze but slows by 2 s per message. The source of the drift was not found.
- **Background tabs** keep rendering with the DOM renderer (05).
- **PERF-01:** If a background process keeps the PTY open after the shell exits, the reader thread lives until that process ends or produces output. Resource use is bounded by the process.
