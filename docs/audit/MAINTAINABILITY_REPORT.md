# Maintainability report (0.9.1)

Perspective: a developer who will maintain the project alone for years. Metrics were measured with `benchmarks/maintainability/metrics.py` (stdlib only).

## Metrics

| Measure | v0.9.0 | 0.9.1 | Note |
| --- | --- | --- | --- |
| Production source files (src, src-tauri/src) | 73 | 82 | +9: `src/locales/<lang>/index.ts` per language (2 lines) |
| Production source lines | 27,591 | 28,120 | Codex fixes +~1,300, simplifications −~380 |
| Test files / lines | 55 / 14,738 | 55 / 15,060 | |
| Vitest tests | 1,289 | 1,312 | |
| Rust tests (incl. e2e) | 264 (215 + 49) | 284 | |
| Registered Tauri commands | 105 | 106 | `term_ack` added; no command is uncalled by the frontend |
| Language parity | 10 languages × 1,197 keys, none missing/extra | same | checked by `i18n.test.ts` |
| TODO/FIXME, `allow(dead_code)` | 0 | 0 | |
| Longest functions | `sftp_download` 323, `sftp_upload` 282, `forward_start` 235 lines | same | See open recommendations |

Line count is not a goal. The real gain is keeping the same information in one place.

## Simplifications made

| Change | Before | After | What it makes easier later |
| --- | --- | --- | --- |
| English fallback strings embedded in code (`tFallback`, per-component `tr`/`label` helpers) | 186 calls, 18 files; 9 had already diverged from the dictionary text; the fallback branch never ran | Direct `t(...)` | Text now changes in one place, the dictionary. Adding new text does not leave a second English copy in code. |
| Stored password safety check (`stored_secret`) | Two copies in `ssh.rs` and `ftp.rs` | One function (`ssh::stored_secret`) | If the security rule changes it changes in one place, with no drift between copies. |
| Hand-written SHA-1/HMAC | Two copies in `ssh.rs` and `totp.rs` | One copy (`totp::hmac_sha1`, the version that zeroes intermediate buffers). The first positive test for hashed known_hosts was added, using a real OpenSSH vector. | Cryptographic code is in one place, with tests. |
| `TextEditor` error mapping | Dead branches checking `err.ftp.*` keys that are never produced | A single check on the `err.sftp.*` key | Prevents the dead branch from being mistaken for working code. |
| Terminal output coalescing | Inline in SSH, absent locally | `term::forward_coalesced` + shared constants (`FLUSH_INTERVAL`, `FLUSH_MAX_BYTES`) | A new terminal type (serial/telnet) can use the same helper. |
| Local file commands | 6 commands as `#[tauri::command(async)]` synchronous functions (blocks a tokio worker) | Synchronous core + `fs_local::cmd` wrappers | Tests keep calling the synchronous functions unchanged; the blocking rule is visible in one module. |
| CI | A weekly cron ran the whole matrix; Rust jobs waited for the `frontend` job's artifact | Only `audit` on the scheduled run; Rust jobs start immediately with an empty `dist/` placeholder | Shorter feedback loop; no needless weekly runs on 3 operating systems. |

## Architecture summary

The same layers are kept before and after. No new layer, abstraction or framework was added.

```
Svelte 5 (App, components, lib/app.svelte.ts state store)
   │ invoke + Channel (raw bytes)                     ▲ term_ack (0.9.1)
   ▼                                                  │
Tauri commands (lib.rs: locked-vault guard, allowlist)
   ├─ term.rs: terminal registry + coalescing + flow control (0.9.1)
   ├─ local.rs (PTY) · ssh.rs (russh) · telnet.rs · serial.rs
   ├─ sftp.rs (russh-sftp) · ftp.rs (suppaftp) · fs_local.rs (spawn_blocking, 0.9.1)
   ├─ forward.rs · stats.rs · session_log.rs · external_edit.rs
   └─ vault.rs (Argon2id + XChaCha20-Poly1305) · profiles.rs · secrets.rs · totp.rs
```

The only new concept added in 0.9.1 is `Flow` (flow control). It lives inside the registry (`Terminals`), not as a separate service.

## Open recommendations (not applied, a decision is needed)

1. **31 shared blocks in `sftp_download` and `sftp_upload`.** Parallel small-file transfer is duplicated across the two functions. High value but risky; it should be done in a separate release, alongside the transfer e2e tests.
2. **Commands unreachable from the UI:** `fs_read_text`, `ssh_default_keys`, `sftp_chown`, `sftp_symlink` and all of TOTP (`totp.rs`, 275 lines). If TOTP is to be removed, the vault's `totp` field must not be deleted; deleting it would lose existing user data.
3. **The same constants in Rust and TS sit without a mapping test:** minimum password length 10, snippet name at most 60. Adding two lines to the existing `include_str!` test in `types.rs` is enough.
4. **The `sshImport.emptyFilezilla` text** says "No SFTP servers", but the FileZilla importer also takes FTP. It should be updated in 10 languages.
5. **Security note (not a regression):** `stored_secret` ignores the protocol; the password of an SSH profile with the same host/port/user could be sent in plain text on an FTP connection.
6. **xterm internal API.** The PTY-01 fix relies on xterm's private `_core.coreService.onUserInput` field; it may break on an xterm upgrade. `TerminalPane.test.ts` catches this on upgrade.

## Most valuable decisions for a solo developer

- **Shared terminal helpers live in `term.rs`.** Coalescing and flow control are in one file with unit tests. Someone adding a new terminal type calls two functions instead of rewriting them.
- **Text lives only in the dictionary.** There is no fallback text in code; a missing key is caught by a test. Adding a language means one folder and a 2-line `index.ts`; if forgotten, the test goes red.
- **Security rules have a single copy** (`stored_secret`, HMAC). An audit looks in one place.
- **Profile options were rejected by measurement.** The release profile and micro-optimizations showed no gain, so they were left alone; no maintenance burden was added.
