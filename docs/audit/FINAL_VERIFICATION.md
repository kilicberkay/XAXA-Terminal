# Final verification (0.9.1)

- Branch: `release/0.9.1`, base `d0270e3` (v0.9.0).
- Contents: Codex's bug fixes ([BUG_HUNT_REPORT](BUG_HUNT_REPORT.md)), closing the findings Codex left open, and performance/simplification changes ([OPTIMIZATION_REPORT](OPTIMIZATION_REPORT.md)).

## Local gates (Linux, CachyOS)

| Check | Result |
| --- | --- |
| `npm run check` (svelte-check) | 274 files, 0 errors, 0 warnings |
| `npm test` (vitest) | 1,312 / 1,312 passed |
| `npm run build` | passed |
| `cargo fmt --check` | clean |
| `cargo clippy --all-targets --locked -D warnings` | clean |
| `cargo test --lib -- --include-ignored --test-threads=1` (Xvfb; includes in-process SSH/SFTP/FTP e2e) | 285 / 285 passed |
| `tauri build --no-bundle` (release) | passed; binary 14,071,744 bytes |
| UI Selenium (`e2e-ui/`, local, without Docker sshd) | First launch, lock, local terminal and driver tests passed. The profile CRUD step hung on the "More actions" click with WebDriver not responding; later steps were cancelled. **The same hang occurred identically on the v0.9.0 (`d0270e3`) debug binary**, so it is not a regression (CI-04). It also hung after the context menu change was reverted. The `ui-e2e` run in CI is the reference. |

## Codex gaps closed

| ID | Fix | Test |
| --- | --- | --- |
| SSH-04 | Time limit on authentication steps (`auth_reply`) | `connect_errors`: unresponsive server → `err.ssh.timeout`. Without the fix the test hung. |
| RUST-05 | Local file commands run via `spawn_blocking` | `commands_run_on_blocking_pool` |
| SEC-02 | Size limit on vault read and write | `oversized_vault_file_is_rejected_without_reading` |
| UI-02 | Focus is restored when the context menu closes | `ContextMenu.test.ts` |
| SVE-02 | Profile save dialog closes with its tab | `app.test.ts`. Red without the fix. |
| XPL-01 / XPL-02 | The window is shown if the tray cannot be set up; the tray service is re-checked on close | Code review only; not verified on a real desktop |
| PERF-02 | Output coalescing and flow control | [OPTIMIZATION_REPORT](OPTIMIZATION_REPORT.md) §1–2 |

## Found in CI

- `ui-e2e` failed on its first run at the remote edit step. In the screenshot, the name `xaxa-e2e-4427-incele.conf` typed into the terminal had arrived as `xaxa-ee2-4427-inecle.conf`.
- Root cause: `term_write` and `term_write_raw` were `async` commands, so consecutive keystrokes raced on different workers.
- Fix: The commands were made synchronous; they now run on the main thread in arrival order. All write implementations use the non-blocking `try_send`.
- The same race existed in v0.9.0 (the commands were `async` there too).

## Independent review (agent 12) and outcome

| Finding | Severity | Outcome |
| --- | --- | --- |
| A flow-control wait in the SSH reader stalls the whole russh connection | High | Removed from SSH; kept only for the local PTY |
| Moving session logging to the forwarder caused data loss and ordering problems | Medium | Logging moved back to the read point; at EOF there is no exit before the queue drains |
| A vault larger than the read limit could be written | Low | The limit also applies on write |

## Security

- **Unchanged:** Host key verification, cipher algorithms, the KDF and the vault format did not change.
- **`term_ack` is on the locked-vault allowlist.** It only takes a byte count; it returns no data.
- **SETSTAT merging:** Affects only attribute requests. Integrity (`.part` + rename) is the same.
- **Test data:** No real vault, `~/.ssh` or production server was used. Tests ran with a temporary directory and fake credentials.

## Could not be verified

- **Windows and macOS runtime:** Builds and tests will run in CI. No performance measurement or manual trial was done.
- **Tray behavior on a real desktop** (XPL-01/02).
- **FileZilla and FTP speed measurement:** See [FILEZILLA_COMPARISON](FILEZILLA_COMPARISON.md).
- **Flow-control ordering test:** `pty_exit_after_large_output_keeps_order` passed on this machine even without the fix; there is no red/green proof for the fix.
- **CI changes** (`ci.yml`): Will run for the first time on the release PR.

## Known risks

- **No webview backpressure on SSH.** Same as v0.9.0: With very fast SSH output, xterm may drop chunks at the 50 MB limit.
- **PTY-01 relies on a private xterm field:** `_core.coreService.onUserInput`.
- **`stored_secret` ignores the protocol.** A pre-existing condition; details in [MAINTAINABILITY_REPORT](MAINTAINABILITY_REPORT.md) recommendation 5.
- **PERF-01:** A background process that keeps the PTY open keeps the reader thread alive.
- **Selenium profile CRUD step (CI-04):** Hangs on every run on this machine, including v0.9.0; root cause not found (the WebKitWebDriver click call does not return).
