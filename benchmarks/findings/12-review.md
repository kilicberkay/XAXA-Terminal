# Agent 12 — Independent review and regression verification

Scope: `git diff d0270e3..HEAD` (release/0.9.1, HEAD 9e63e08). Working tree: `xaxa-terminal-rel`. Production code was not edited.
Patch suggestions: `benchmarks/findings/patches/12-1.diff`, `12-2.diff`, `12-3.diff` (`git apply --check` passed in the rel tree).

## Gates

All under the `flock` lock, in the rel tree (HEAD 9e63e08), `CARGO_TARGET_DIR=~/.cache/xaxa-perf-targets/rel12`:

| Gate | Result |
| --- | --- |
| `npm run check` | passed (0) |
| `npx vitest run` | passed: 51 files, 1312 tests |
| `npm run build` | passed; language chunks are separate (`tr-*.js` etc.), the top-level await is preserved in `index-*.js` |
| `cargo fmt --all -- --check` | passed |
| `cargo clippy --all-targets --locked -- -D warnings` | passed |
| `xvfb-run -a cargo test --all-targets --locked -- --include-ignored --test-threads=1` | passed: 284 tests (including e2e), 0 failures |

Patch build check: 12-1/2/3 were applied to a copy of HEAD (`git archive`) → `cargo fmt --check` passed, `cargo clippy --all-targets
--locked -D warnings` without warnings, `cargo test --lib term:: local:: vault::` 70/70 passed. The full e2e was not run with the patched version.

## Findings (by importance)

### 1. HIGH — The flow wait in the SSH reader stalls the whole SSH connection (head-of-line blocking at the connection level)

- Where: `src-tauri/src/ssh.rs:1987` (`flow.wait().await`, at the start of the `shell_reader` loop); `term.rs:80` (`Flow::wait`).
- The assumption in the code ("the russh window fills and the server stops sending") is not true in russh 0.65.4:
  - `russh-0.65.4/src/client/encrypted.rs:608-629`: when CHANNEL_DATA arrives, the window is adjusted **while the packet is received**
    (`adjust_window_size` + `client.adjust_window`). Whether the application reads does not affect the window.
  - In the same place `chan.send(ChannelMsg::Data{..}).await`: a per-channel bounded mpsc (`channel_buffer_size`, default 100,
    `client/mod.rs:2802`; not changed in the project). When the queue fills, this `await` stalls the connection's **single** packet-processing loop
    (`process_packet` is awaited sequentially inside `run_inner`, `client/mod.rs:2057`, `2108`).
- Failure scenario: While `cat big.log` / `yes` runs in one pane on the same SSH connection (xterm processes slower than the server),
  an SFTP transfer on the same connection, port forwards, a second shell pane and server statistics (`stats.rs` channel
  open timeout) drop to the xterm speed of the busy pane. If acknowledgments never arrive (the frontend is stuck) the connection advances at
  2 s per message (`FLOW_STALL`): tunnels and SFTP effectively stop; the chance of hitting SFTP/stat timeouts is **suspected, not measured**.
  In v0.9.0 the reader never waited, so this stall did not exist: a regression.
- Evidence: code reading (the lines above). The magnitude of the impact was not measured.
- Suggestion (`12-1.diff`): remove the wait in the SSH reader; delete the now-unused `Flow::wait`, the `notify` field and the async test.
  `wait_blocking` for the local PTY stays (backpressure goes only to that process). Real backpressure for SSH can only be done with per-channel
  window control (russh `Handler::adjust_window` / adjusting the window according to consumption); separate work.
  `cargo clippy` is needed after the patch (see Gates: patch build check).

### 2. MEDIUM — Local PTY: when the process ends, the tail of the session log is lost, and `term-exit` arrives before the remaining output

- Where: `src-tauri/src/local.rs:517` (`session_log::tee` on the batcher thread, in the same place as `flow.wait_blocking()`),
  `local.rs:544-545` (the waiter calls `term::finished` after 300 ms), `term.rs:198-202` (`finished` → `session_log::stop_detached`),
  frontend `src/lib/app.svelte.ts:1336` (`stopSessionLog` on `term-exit`).
- Root cause: A 256-chunk queue (up to ~16 MiB) was put between the reader and the sender, and the sender waits when xterm falls 4 MiB behind.
  `tee` is now done at send time rather than at read time. When the process exits the waiter waits at most 300 ms and then calls
  `finished`; `stop_detached` closes the log, and subsequent `tee` calls are silently dropped (`session_log.rs:57-65`).
- Scenario: With logging on, `cat 50MB.log; exit` (or a `bash -c 'cat big'` profile). `cat` finishes writing to the PTY and the shell exits;
  while megabytes of not-yet-logged output are still in the queue the log closes → the log file ends incomplete (data loss, no warning).
  The pane also moves to the "exited" state and the remaining output keeps flowing to the screen afterwards (visual; no loss).
  In v0.9.0 `tee` was done at read time.
- Evidence: code reading; not reproduced by running.
- Suggestion (`12-2.diff`): move `tee` back to the reader thread (read time). For screen ordering the waiter could additionally wait
  longer on `done_rx`; but the 300 ms limit is deliberate so that a tab does not hang for processes that keep the PTY open in the background,
  so it is not recommended.

### 3. LOW — Vault writing does not check the read limit: a vault over 64 MiB is written but cannot be opened afterwards

- Where: `src-tauri/src/vault.rs:658` (`write`), the limit `vault.rs:49` (`MAX_IMPORT_BYTES = 64 MiB`), reading `read_vault_file`.
- Scenario: If the vault payload (profiles, keys, known_hosts ≤4 MiB, snippets ≤500) exceeds 64 MiB the write succeeds;
  at the next `unlock` the main file gives `FileTooLarge` → `err.vault.read`. Since falling back to `.bak` is tried only on a format error
  (`Err((e, true))`), the user stays locked out. In practice reaching this size is hard: low probability, high impact.
- Suggestion (`12-3.diff`): after `seal`, reject with `err.fs.tooBig` if `bytes.len() > MAX_IMPORT_BYTES` (before writing).
  Alternative: also try `.bak` for `FileTooLarge` in `unlock`.

### 4. LOW / info — Flow control design notes (no bug found)

- `Flow::wait_blocking`: the condition is checked under the same lock, and `close` also takes the lock and writes `closed` → no lost wakeup.
- `Flow::wait`: `notified()` is created before the check; tokio `notify_waiters` also wakes a `Notified` that has been created (not yet
  polled) → no lost acknowledgment.
- Lock order: `flows` and `inner` are not nested; `term_ack` takes `flows`→`unacked`; there is no reverse order → no deadlock.
- Terminal close: `remove`/`close_all` close the flow, a waiting reader is released immediately. Local: `flow()` is called after `insert`
  and before the waiter thread → no orphaned `Flow` record is created for a closed terminal. SSH: the same.
- Acknowledgment drift: the frontend acknowledges only in multiples of `ACK_STEP` (128 KiB); the remainder <128 KiB is far below the limit (4 MiB).
  The component does not reconnect (dispose = `term_close`), so no source of permanent drift was found. If there were drift
  the terminal would not freeze but slow to 2 s per message (the counter never resets) — this should be noted as a deliberate limit.
- Byte units are consistent: backend `chunk.len()`, frontend `Uint8Array.length`.
- Serial/telnet do not call `flow()`; `term_ack` is ignored for them. Correct.

### 5. Security review — no issue found

- `term_ack` is in the locked-vault allowlist (`lib.rs:218`): it only decrements a counter, it returns/writes no data. It is needed because the output of open
  terminals continues while locked (otherwise a 2 s slowdown). Safe.
- The `stored_secret` move: the old FTP copy and the SSH version perform the same check (host lowercase, port, user);
  the error mapping is equivalent (`spawn_blocking().ok().and_then(Result::ok).flatten()` ≡ `blocking().ok().flatten()`).
  Note (since v0.9.0, not a regression): the check does not cover the protocol; the password of an SSH profile with the same host/port/user
  can be sent in plain text on an FTP connection. Low priority.
- The `hmac_sha1` change: the totp version is standard HMAC-SHA1 (64-byte block, hashing for a long key), it only zeroes the intermediate buffers.
  The new test for known_hosts matching verifies with an OpenSSH/python vector (`ssh.rs` test `hashed_known_hosts_entry_matches_openssh_hmac_sha1`). No problem.
- Vault read limit: no data loss risk for a valid vault (the limit is 64 MiB, the same as import). The write-side asymmetry is finding 3.
  `FileTooLarge` → overwrite without backup in `write`: acceptable since the file could not be opened with this key anyway;
  the `update` path refuses to overwrite a large file in the external change check (`vault.rs:697`) (there is a test).

### 6. Behavior changes — no issue found (with notes)

- i18n lazy loading: `ready` is never rejected (the error is caught → opens in English, retries on the next language selection).
  If the dynamic import never settles the window stays blank; the chance is very low for a local asset (not suspected, a note).
  Top-level await: preserved in the generated `dist/assets/index-*.js` (`await r;`), `npm run build` passed. Targets:
  WebView2 (Chromium ≥89), WKWebView (Safari ≥15), WebKitGTK ≥2.34 support it. The code already used `Array.prototype.at`, which needs Safari 15.4;
  it adds no extra constraint. Systems with Safari <15 on macOS 10.15 were already unsupported.
  In the 33 changed components/modules, all keys used with `t()` exist in the `en` dictionary (removing tFallback is safe).
- Tray: if the tray cannot be created at startup or there is no host, the window is shown (XPL-01 correct). On each close
  a synchronous DBus call of at most 250 ms (main thread) — acceptable. A note left from v0.9.0: when the close-to-tray
  setting is on but there is no tray host at startup, `set_close_to_tray` returns Ok but `CloseToTray` does not become true;
  if the panel arrives later, closing exits the app (no data loss, not a regression).
- ContextMenu focus restore: it returns to the opening element only if focus is on body or inside the menu; it does not steal the focus of a dialog that opened.
- `app.editor.tabId`: the dialog closes when the tab closes; other open paths are unaffected because they do not pass `tabId`.
- fs_local `cmd` module: `spawn_blocking` + `JoinError` → error text; validation and error mapping are preserved.
- SFTP buffer/persist changes: `persist_parts` changes only when a record is deleted → the conditional call is right.
  If the buffer size grows with the file it only makes smaller reads; correctness is unaffected.
- ProxyJump 256 KiB packet: the russh receiver limit is 256 KiB + header allowance (`cipher/mod.rs:370-380`), no problem.
- CI yml: the YAML parses (python yaml). `check` no longer depends on `frontend`; a root `dist/index.html` placeholder is written for
  `tauri::generate_context!` (`frontendDist: ../dist`, the step runs at the root → right path). No other workflow depends on the
  `frontend-dist` artifact (release.yml builds its own). On the scheduled run only `audit` runs. Note: `cargo clippy`
  in CI is without `--locked` (it was like this before too).

### 7. Codex commit (b40ecc7) — sample

Fixes reviewed: SSH-03 (`wait_channel_reply`, early output queue, dropping `into_stream` on the error path), SEC-01
(`locked_in_session` under the vault mutex; `Vault::new` is called only in `init` → the flag cannot be reset), PTY-01
(`_core.coreService.onUserInput`: the pinned @xterm/xterm 6.0.0 package has the `coreService` field and the `onUserInput` event,
fired right before `onData` inside `triggerDataEvent` → correct; a private API, may break on an xterm upgrade, if the code
cannot find it it writes to the source), PTY-03 (serial writer close flag), RUST-02 (session log `try_lock`, the interrupt after the lock),
FILE-02 (FTP `ftp_step` close/timeout; `.xaxa-part-<id>` + `create_new` is unique by transfer id → no old part
collision), NET-03 (ServerStats backoff), FILE-03 (persist). No suspicious fix was found.

## Skipped

- Findings 1 and 2 were not reproduced by running (verified against the code and the russh source); their impact was not measured.
- The Codex commit's forward.rs, sftp.rs (FILE-03 detail) and the frontend connection state machine (SSH-01/05) were not reviewed line by line.
- The tray and WebView targets were not tried on a real desktop.
