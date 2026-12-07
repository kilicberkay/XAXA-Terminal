# Dependency audit (0.9.1)

Details: [`benchmarks/findings/10-deps.md`](../../benchmarks/findings/10-deps.md). `cargo-audit` and `cargo-deny` were not installed on the machine; Cargo.lock was scanned by hand. The `cargo-deny` job in CI is still in place.

## Numbers

| Metric | v0.9.0 | 0.9.1 |
| --- | --- | --- |
| Direct Rust dependencies | 27 | 27 |
| Unique crates (Linux, normal edges) | 447 | 447 |
| Crates with multiple versions (`cargo tree -d`) | ~35 | ~35 |
| npm production / development dependencies | 12 / 13 | 12 / 13 |
| `cargo check --all-targets`, clean | 1 min 06 s | not measured (dependencies unchanged) |
| `cargo check`, incremental | 0.7 s | — |
| `npm run check` / `npm test` | 3.2 s / 11–16 s | ~3.5 s / 14 s (1,312 tests) |
| npm audit | 0 advisories (Codex) | dependencies unchanged |

No dependency was added, removed or upgraded. The lock files did not change.

## Findings

1. **There is no direct Rust dependency that can be removed.** All were verified as used in `src/`.
   - The `suppaftp` `deprecated` feature is required: implicit FTPS (`ftp.rs`) depends on it.
   - The `russh` `flate2` feature is required: zlib compression (`ssh.rs`).
   - The tokio features and rustls `tls12` are in use.
2. **There is no unused npm package.** `selenium-webdriver` is only for `e2e-ui/`; it does not go into the bundle. The fonts are variable and non-italic, ~155 KB in total. The Cyrillic subset is needed for `ru`; dropping Vietnamese and cyrillic-ext would save ~29 KB, which was not done because it is cosmetic.
3. **Multiple versions** (aes 0.8/0.9, sha2 0.10/0.11, zbus 5/6 …) come from keyring, the tauri plugins and russh. Upgrading was left as a separate task.
4. **Noted in Cargo.lock (not verified):** `rsa 0.10.0` (old Marvin advisory; russh `rsa` feature), `ssh-key 0.7.0-rc.12` and other rc crypto crates, `rand 0.8.8`. Advisory status could not be verified without cargo-audit; the `cargo-deny` result in CI should be the reference.
5. **CI (applied):**
   - The weekly scheduled run only runs the `audit` job.
   - Rust jobs no longer wait for the `frontend` job.
   - A 15 min timeout was added to the `frontend` job.
   - These changes have not run in CI yet; they will be verified in the release PR.
6. **CI (not applied):**
   - The `release.yml` `preflight` job repeats the `ci.yml` gates and holds up the 4 platform builds. It was kept as a deliberate safety net.
   - The Docker image in `ui-e2e.yml` is built without a cache.

Replacing crypto, SSH, terminal parsing and network dependencies with custom code was not recommended.
