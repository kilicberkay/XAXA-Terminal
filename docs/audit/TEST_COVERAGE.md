# Test coverage

## Comparison

| Gate | Baseline `d0270e3` | Patched working copy |
| --- | --- | --- |
| `npm ci` | 148 packages installed | Manifest and lockfile are the same |
| `npm run check` | 0 errors, 0 warnings | 0 errors, 0 warnings |
| `npm test` | 51 files, 1289 passed | 51 files, 1302 passed. |
| `npm run build` | Passed | Passed. The Vite large chunk warning exists in both versions. |
| `cargo fmt --all -- --check` | Passed | Passed |
| `cargo check --all-targets --locked` | Passed | Passed |
| `cargo clippy --all-targets --locked -- -D warnings` | Passed | Passed |
| `cargo test --all-targets --locked` | 215 passed, 1 transient editor failure, 49 ignored protocol tests | 219 passed, 59 protocol tests run separately. The 12 earlier repeats after the editor fix also passed. |
| Xvfb, in-process russh, SFTP and loopback FTP | 49 passed | 59 passed |
| Isolated local OpenSSH | No separate baseline run | In the previous round, 5 protocol tests passed: password, key, shell, SFTP and local tunnel. Each scenario also connected to the in-process server. |
| Production Tauri and DEB | `tauri build --no-bundle` passed | Production build and DEB generation were done. |
| Selenium, Linux/Xvfb | 7 desktop tests passed after build | 13/13 passed on the current release binary. Seven desktop, five isolated real OpenSSH/SFTP and one driver regression. The profile menu had timed out in the previous three runs and passed in the current two. |
| Selenium process isolation | Waiting on a fixed port and on a missing driver failure | The missing driver regression passed. Two concurrent real WebView sessions kept independent storage values. |
| npm advisory scan and Arch template | npm 0 advisories. ShellCheck, Bash syntax and synthetic package metadata comparison passed. | Dependencies and templates are the same |

## Feature and evidence matrix

| Feature | Implementation | Verified scope | Open scope |
| --- | --- | --- | --- |
| Local terminal, tabs, splits, zoom, Multi-Exec, search and copy | [local.rs](../../src-tauri/src/local.rs), [term.rs](../../src-tauri/src/term.rs), [TerminalPane.svelte](../../src/components/TerminalPane.svelte), [TerminalTab.svelte](../../src/components/TerminalTab.svelte) | Vitest terminal and tab behavior, Rust real PTY, Selenium local search and session restore in the baseline version. In a separate production WebView scenario, 3×3 and Multi-Exec input to nine local shells passed. | All platform shells, long-running 3×3 stress, WebGL context loss |
| Serial, Telnet, session recording | [serial.rs](../../src-tauri/src/serial.rs), [telnet.rs](../../src-tauri/src/telnet.rs), [session_log.rs](../../src-tauri/src/session_log.rs) | Serial close queue test, loopback Telnet, recording file and ANSI parsing. On Linux, conflicting recordings to the same file and a hard link check. | Serial hardware, real Telnet client interaction, conflicting recordings on Windows/macOS |
| SSH sessions, key management, ProxyJump | [ssh.rs](../../src-tauri/src/ssh.rs), [keygen.rs](../../src-tauri/src/keygen.rs), [api.ts](../../src/lib/api.ts) | Password, encrypted and unencrypted key, 2FA, agent, changed host key, disconnect and timeout fixtures. Vitest connection and lifecycle. | Certificates, agent forwarding and real network changes |
| SFTP, FTP and local files | [sftp.rs](../../src-tauri/src/sftp.rs), [ftp.rs](../../src-tauri/src/ftp.rs), [fs_local.rs](../../src-tauri/src/fs_local.rs), [FileManager.svelte](../../src/components/FileManager.svelte) | SFTP parallel transfer, resume, cancel, permissions, interruption, symlink, remote copy, archive and external editor. Different content with equal metadata, modified partial files, healthy partial offset and shared session after a subsystem rejection. FTP parsing, input and local transfer lifecycle. | FTPS and FTPES runtime, real disk full |
| Vault, OS keyring, TOTP, import | [vault.rs](../../src-tauri/src/vault.rs), [totp.rs](../../src-tauri/src/totp.rs), [importers.rs](../../src-tauri/src/importers.rs), [sshconfig.rs](../../src-tauri/src/sshconfig.rs) | Encrypted format, password, backup, corrupt data, TOTP RFC vectors, importer fixtures | Real keyring, write test with power loss |
| Tunnels and monitoring | [forward.rs](../../src-tauri/src/forward.rs), [stats.rs](../../src-tauri/src/stats.rs), [ForwardsView.svelte](../../src/components/ForwardsView.svelte) | In-process local, remote and dynamic forwarding, port reuse, SOCKS5, connection drop, remote stop rejection and timeout. Recovery from a transient monitoring error in a component test. | IPv4/IPv6 real network matrix, all error branches of remote tunnel start cleanup, real SSH statistics outside Linux |
| Language, theme, desktop | [locales](../../src/locales), [settings.svelte.ts](../../src/lib/settings.svelte.ts), [lib.rs](../../src-tauri/src/lib.rs) | 1200 keys in 10 languages, 22 localization tests, English/Arabic/Turkish switching, theme and settings persistence | WebView check of the 20 language/theme combinations, Wayland and native tray environment |
| Command palette, shortcuts, snippets, settings, menus and dialogs | [App.svelte](../../src/App.svelte), [components](../../src/components) | Component tests, profile CRUD, vault lock, layout focus regression | Real WebView keyboard, screen size and accessibility matrix for every interaction |

Unix protocol tests were run with Xvfb under a separate `TMPDIR` for each run, with the `--ignored --test-threads=1` option. Selenium also used a separate D-Bus session and a temporary user configuration.

## Evidence for specific failure scenarios

| Behavior | Test that runs | Condition not verified |
| --- | --- | --- |
| Network delay, disconnect and wrong credentials | `connect_errors`, `keepalive_detects_silent_server`, `auth_rejections`, `interactive_auth_expires` | Waiting while the first SSH authentication response does not arrive, physical Ethernet/Wi-Fi switching and the system sleep cycle |
| Permission and connection errors during an SFTP transfer | `sftp_permission_denied`, `sftp_server_disconnect_mid_transfer`, `sftp_transfer_cancel_while_planning` | Physical disk full, a real remote read-only mount and a transfer still running while the app closes |
| SFTP source and target content integrity | `sftp_resume_checks_existing_targets_with_equal_metadata`, `sftp_transfer_pause_and_resume`, `transfer_rebind_and_discard`, `sftp_remote_copy_between_servers` | Concurrent external writes through the same open file handle during a transfer |
| FTP/FTPS/FTPES connection and transfer | FTP parsing and input unit tests. On loopback FTP: manual close, 30 seconds of inactivity, server close and successful download/upload. The frontend test covers reconnecting from a closed FTP tab. [Tauri protocol fixtures](../../src-tauri/tests/e2e/files.rs) | FTPS and FTPES TLS session, remote target integrity of an FTP upload after an interruption |
| Raw terminal mouse bytes | Target separation with Multi-Exec on in a component, the API argument contract and Rust byte equality | An interactive terminal application using a real X10 mouse report from the WebView |
