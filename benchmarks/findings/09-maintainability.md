# 09 — Maintainability and architectural simplification

Baseline: v0.9.0 (d0270e3). Viewpoint: a developer who will maintain the project alone for years.
This report makes no code changes; the suggestions are in the `patches/09-*.diff` files.

## Metrics (before → after patches)

Counting: non-empty lines that are not `//` comments. In Rust, `#[cfg(test)] mod` blocks were separated from production.
Script: `benchmarks/maintainability/metrics.py` → `results/09/metrics-{before,after}.json`.

| Group | Files | Before | After (09-1..4) |
|---|---:|---:|---:|
| Rust production (`src-tauri/src`) | 22 | 12,994 | 12,890 |
| Rust inline tests | – | 6,115 | 6,121 |
| TS production (`src/**/*.ts`) | 18 | 3,494 | 3,489 |
| Svelte (`src/**/*.svelte`) | 33 | 11,103 | 11,065 |
| TS tests | 55 | 14,738 | 14,748 |
| **Production total** | 73 | **27,591** | **27,444** (−147) |

The line gain is small, because the real gain is not lines but the number of sources of truth: 186 embedded English
copies and 12 local translation helpers were deleted, one of the two hand-written SHA-1/HMAC copies was removed, and a copy of a
security-relevant matching check was removed.

The 15 longest functions (approximate, from the signature line to the closing brace):

| Lines | Location |
|---:|---|
| 323 | `src-tauri/src/sftp.rs:1413` `sftp_download` |
| 282 | `src-tauri/src/sftp.rs:1740` `sftp_upload` |
| 235 | `src-tauri/src/forward.rs:248` `forward_start` |
| 210 | `src-tauri/src/importers.rs:620` `parse_mobaxterm` |
| 209 | `src-tauri/src/lib.rs:259` `run` (builder; its length is natural) |
| 179 | `src-tauri/src/ssh.rs:885` `connect_tcp` |
| 152 | `src-tauri/src/ssh.rs:1468` `connect` |
| 147 | `src-tauri/src/sftp.rs:2261` `upload_file` |
| 145 | `src-tauri/src/external_edit.rs:188` `external_edit_open` |
| 139 | `src-tauri/src/telnet.rs:105` `feed` |
| 138 | `src-tauri/src/ssh.rs:1231` `connect` |
| 137 | `src-tauri/src/vault.rs:424` `merge` |
| 135 | `src-tauri/src/ssh.rs:1630` `authenticate` |
| 130 | `src-tauri/src/importers.rs:465` `parse_filezilla_xml` |
| 130 | `src-tauri/src/local.rs:409` `local_open_sync` |

On the TS/Svelte side the longest are: `app.svelte.ts:1640 restoreSession` 91, `app.svelte.ts:1180 connectFtpTab` 86,
`fm/FilePane.svelte:474 onKeydown` 81, `app.svelte.ts:1789 connectSsh` 78.

Checks that came out clean (with evidence):
- All 105 registered Tauri commands have an `invoke("…")` counterpart in the frontend; there is no unregistered call
  (`results/09/tauri-commands-*.txt`).
- No TODO/FIXME/XXX/HACK. No `#[allow(dead_code)]`.
- Locale parity: 10 languages × 1197 keys, 0 missing/extra. **An automated test already exists**:
  `src/lib/i18n.test.ts` "dictionary integrity" (section files, key set, `{placeholder}`, `<b>/<code>`,
  plural `other`) and "all constant keys in the code are defined in en". No new vitest is needed.
- Dead i18n keys: 0, by constant match + dynamic prefix (`settings.${key}`, `profile.color_${c}` etc.).
  Every key in `en/err.json` is produced in Rust/TS.
- Rust ↔ TS model duplication is checked field by field in the `types.rs` test with `include_str!("../../src/lib/api.ts")`;
  this is a good pattern.
- All direct npm and Cargo dependencies are used.

## Findings (by importance)

### 1. Embedded English fallback texts: a second source of truth, 9 copies have already drifted — PATCH 09-1
- **Location:** 18 files, 186 calls. A local helper copied in 11 components
  (`const tr = (key, fallback) => has(key) ? t(key) : fallback`, `const label = …`), `i18n.svelte.ts:57 tFallback`,
  `has("k") ? t("k") : "…"` ternaries (Sidebar 6, ServerStats 5, SnippetsPanel 3, SecuritySettings 1,
  app.svelte.ts 3), `ProfileDialog` `PROTOCOLS[].fallback`, `SettingsDialog` `SCHEME_LABELS`.
- **Root cause:** The fallback branch never runs. `lookup()` already falls back to `en`; `i18n.test.ts` requires every `tr(...)`
  key to be in `en`, and the parity test requires it in every language. All 186 keys are in `en`
  (verified with a script).
- **Evidence (drift):** `results/09/i18n-fallback-drift.txt` — 9 fallbacks differ from the `en` value, e.g.
  `profile.proxyPort` is "Port" in the code and "Proxy port" in the dictionary; the same key `sidebar.jumpBadge` is written in one place with the
  fallback "ProxyJump" and in another with "Jump".
- **Suggestion:** Everything becomes a direct `t(key[, params])`. Only in `TerminalPane`, because the local `t` in the terminal setup scope
  is the xterm instance, a `t as tr` alias (commented) was used; `app.svelte.ts` already uses this pattern.
  The previously unused `has` import in `ForwardsView` was also deleted. The test regex was reduced to `(?:t|tr)`.
- **Future ease:** A text change is made in one place (JSON); someone writing a new component does not see a helper to
  copy; the translator does not look for English text forgotten in the code.
- **Risk:** Low. The on-screen text does not change (the fallback branch was dead). Verification: `svelte-check` 0 errors,
  `vitest` 51 files / 1289 tests passed.

### 2. The `stored_secret` security matching is in two copies — PATCH 09-3 + 09-4
- **Location:** `src-tauri/src/ssh.rs:798` and `src-tauri/src/ftp.rs:269`; the identical
  "the saved password only if it matches the profile's host/port/user triple" check.
- **Root cause:** Copied when FTP was added.
- **Suggestion:** `ssh::stored_secret` becomes `pub(crate)`; FTP calls it; the copy in `ftp.rs` and the now-unused
  `profiles::self` import are deleted. Behavior is the same (`spawn_blocking` + error → `None`).
- **Future ease:** If the matching rule is tightened (e.g. case in the user name, IDN hosts) it changes in
  one place; no silent security difference can arise between the two protocols.
- **Risk:** Low. `09-4` depends on the `pub(crate)` change in `09-3`.

### 3. Hand-written SHA-1 + HMAC-SHA1 in two copies — PATCH 09-3
- **Location:** `ssh.rs:286 sha1`, `ssh.rs:348 hmac_sha1` (known_hosts `|1|` matching) and `totp.rs:110/173`.
- **Root cause:** The same algorithm was written separately in two modules; the `totp` version zeroes the intermediate buffers (a superset).
- **Evidence:** `results/09/dupes-before.txt` (16 shared windows). There was no positive test for `matches_hashed_host`.
- **Suggestion:** `ssh.rs` uses `crate::totp::hmac_sha1`, its own copy (~85 lines) is deleted. A new test was added with a real OpenSSH
  `|1|salt|hash` entry produced with Python `hmac`
  (`hashed_known_hosts_entry_matches_openssh_hmac_sha1`).
- **Future ease:** The crypto code is in one place, protected by a test vector.
- **Note:** The `sha1`/`hmac` crates are indirectly in `Cargo.lock`; making them a direct dependency would delete ~140 more
  lines but needs approval for a new dependency (not included in the patch).
- **Verification:** `cargo clippy --all-targets -D warnings` clean; `cargo test --lib ssh:: totp:: ftp:: vault::tests::merge`
  41 passed (`results/09/cargo-test-patched.log`).

### 4. Dead branches for error keys that are never produced — PATCH 09-2
- **Location:** `src/components/fm/TextEditor.svelte:149 isRecoverableReadError` has 4 conditions for `err.ftp.notText` /
  `err.ftp.tooBig`.
- **Evidence:** These keys are neither in Rust nor in the dictionary; FTP reading also returns `err.sftp.*`
  (`ftp.rs:573,596,622,627,629`).
- **Suggestion:** Take the key with `raw.split("|", 1)[0]`, leaving two comparisons. A small test was added for a parameterized key and
  a similarly named key.
- **Future ease:** A reader does not look for a nonexistent FTP error contract.

### 5. Commands unreachable from the UI and the "orphan" TOTP feature — decision needed, no patch
Wrappers defined in `api.ts` but called only in `api.test.ts` (verified with grep):
- `fsReadText` → `fs_read_text` (`fs_local.rs:143`)
- `sshDefaultKeys` → `ssh_default_keys` (`ssh.rs:1857`)
- `sftpChown` → `sftp_chown` (`sftp.rs:587`; has a Rust e2e test)
- `sftpSymlink` → `sftp_symlink` (`sftp.rs:622`; has a Rust e2e test)
- `totpSet/totpClear/totpCode` → `profiles.rs:368-389`. **TOTP has no UI at all**: `totp.rs` (275 lines),
  the vault field `Payload.totp`, `Profile.hasTotp`, 4 `err.totp.*` keys × 10 languages, and it is listed as a feature in the CHANGELOG.

These commands enlarge the IPC surface (locked-vault allowlist, authorization checks, maintenance) but offer nothing
to the user. Options: (a) add the UI, (b) remove the command registration and the `api.ts` wrapper, keeping the Rust function in a test
if needed. For TOTP the vault field **must not be deleted** (it would drop data in existing vaults). After 09-3
`ssh.rs` depends on `totp::hmac_sha1`; if TOTP is removed this function must be moved. No patch was written since it is a product decision.

### 6. Duplicated transfer logic (sftp.rs) — high value, high risk; no patch
- `sftp_download` ↔ `sftp_upload` have 31 shared 6-line windows (the block that transfers small files with parallel workers),
  `sftp_upload` ↔ `upload_file` 16, `sftp_remove` ↔ `apply_metadata_recursive` 2 (breadth-first traversal,
  `MAX_RECURSIVE_ENTRIES`, skipping `\u{fffd}`).
- The two functions are the two longest in the file (323 / 282 lines). When the pause, resume, cancel and rate-limit
  rules change, the same fix is needed in two places.
- Suggestion: extract the parallel small-file block into a single helper function (not a new layer, in the existing file).
  No patch was written because of the risk of conflicting with the agents working on transfer performance; it should be done as separate work
  under the e2e transfer tests.

### 7. The same constants in Rust and TS, no matching test — low priority
- Vault password minimum 10: `src/lib/password.ts:3 MIN_PASSWORD` ↔ `vault.rs:50 MIN_PASSWORD_CHARS`.
- Snippet name at most 60: `src/lib/snippets.ts:7 NAME_MAX` ↔ `vault.rs:398` constant `60`.
- If they diverge, the TS form accepts and Rust rejects (or vice versa). Suggestion: add a two-line constant comparison to the
  `include_str!` test in `types.rs`; no new layer is needed.

### 8. Dictionary content is stale — translation work
`sshImport.emptyFilezilla` says "No SFTP servers found in FileZilla"; the FileZilla importer also takes FTP/FTPS/FTPES
(`importers.rs` tests `parses_filezilla_ftp_ftps_ftpes_…`). The fallback in the deleted code ("SFTP/FTP") was correct.
The text must be updated in 10 languages (09-1 does not change the text).

### 9. Other observations — low priority
- The base64 decoder is in two copies: `ssh.rs:259 b64_decode` ↔ `importers.rs:345 decode_base64_bytes` (the second is a superset that
  skips whitespace). Left alone so as not to add a dependency between modules.
- 31 `.catch(() => {})`: most are "best effort" cleanup such as closing/disconnecting, reasonable.
  `SettingsDialog.svelte:46` (autostart state) and `SecuritySettings.svelte:47` (vault location) hide a read error;
  the user sees an empty field. The 156 `let _ =` / `.ok();` in Rust were not examined one by one.
- `App.test.ts` mocks the `./lib/app.svelte` functions: it tests the shortcut → function mapping, not the
  behavior. Acceptable, but these tests also pass when the real flow breaks.
- Large files: `sftp.rs` 2902, `vault.rs` 2668, `ssh.rs` 2592, `app.svelte.ts` 1866, `FilePane.svelte` 1432
  lines (including tests). Splitting is not recommended; first remove the duplication in finding 6.
- Tests unstable under load: in a full vitest run one test each from `app.connect.test.ts` and `app.test.ts`
  failed with a timeout; run alone, 162/162 passed (the machine was loaded by other agents).

## Patches

| File | Contents | Verification |
|---|---|---|
| `patches/09-1.diff` | Embedded i18n fallbacks, 12 helpers, `tFallback` deleted (21 files, +208/−255) | svelte-check 0 errors; vitest 1289/1289 |
| `patches/09-2.diff` | `TextEditor` dead `err.ftp.*` branches + test | the relevant tests passed |
| `patches/09-3.diff` | `ssh.rs` SHA-1/HMAC copy deleted, `totp::hmac_sha1` shared, hashed-host test; `stored_secret` `pub(crate)` | clippy -D warnings clean; 41 Rust tests passed |
| `patches/09-4.diff` | FTP `stored_secret` copy deleted (requires 09-3) | same build |

The four patches together apply cleanly to the worktree baseline with `git apply --check`.

## Reusable scripts
- `benchmarks/maintainability/metrics.py <root> <out.json>`: line counts, function lengths,
  locale parity, unused keys.
- `benchmarks/maintainability/dupes.py <root> [N]`: duplicated N-line blocks.
- `benchmarks/maintainability/i18n_fallbacks.py <root> [--rewrite]`: inventory and drift of embedded fallback texts.

## Not measured
- Full `cargo test` and Rust e2e were not run (only the affected modules); full `cargo clippy --all-targets` was run.
- `npm run build` and UI e2e (tauri-driver) were not run.
