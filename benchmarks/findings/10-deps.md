# Agent 10: Dependencies, toolchain, build efficiency

Baseline: v0.9.0 (d0270e3). Production code was not touched. Raw measurements: `benchmarks/results/10/` (`summary.txt`, `check-timing.txt`, `npm-timing.txt`, `tree-linux.txt`).

## Measurements (under flock, single run; noisy)
| Measurement | Result |
|---|---|
| `cargo check --all-targets` clean (Linux, empty target dir) | 1 min 06 s (cargo's own report); no warnings at the tail of the output |
| `cargo check` incremental (touch lib.rs / ssh.rs) | 0.72 s / 0.66 s |
| `npm run check` | 11.5 s cold, then 3.4 / 3.2 s |
| `npm test` (51 files, 1289 tests) | 25.1 s cold, then 15.9 / 14.0 s (vitest: 51 workers × ~322 ms startup) |
| `vite build` | 1.2-1.4 s |
| Dependency tree (Linux) | 447 unique crates, 27 direct; ~35 crates in more than one version |
Note: `/usr/bin/time` and `bc` are missing; times come from cargo/`date +%s%N` output. The clean build is a single sample, no p99/median. Release build time was not measured (the baseline build belongs to someone else).

## Findings (by importance)

### 1. CI: the scheduled (weekly) run needlessly runs the whole matrix — medium
The cron at `.github/workflows/ci.yml:8-9` runs all jobs every Monday (frontend, Windows/macOS/Linux rust, Docker e2e); only the `audit` job (advisory/cargo-deny) gives a time-dependent result, the code did not change. Suggestion: add `if: github.event_name != 'schedule'` to the `frontend` and `check` jobs. Gain: ~3 OS Rust builds + e2e minutes per week (not measured, GitHub runner time). Risk: none. Patch: `patches/10-1.diff`.

### 2. CI: Rust jobs needlessly wait for the `frontend` job — medium
`ci.yml:44-47,72-76`: the `check` job has `needs: frontend` and downloads an artifact only for `dist/`. `tauri::generate_context!` only needs a file in `dist/`; clippy and `cargo test --lib` do not depend on the real frontend. Verified locally: `cargo check --all-targets` passed clean with an empty `dist/index.html` (18.9 s incremental; the real `src/lib/api.ts` must be alongside, a unit test uses `include_str!("../../src/lib/api.ts")`, and CI has a full checkout). Gain: the critical path shortens by the `npm ci + check + test + build (+shellcheck)` time (the Windows/macOS runs also start immediately); the upload/download-artifact steps go away. Risk: a test looking at the embedded frontend in the future; then it is reverted. The same patch adds `timeout-minutes: 15` to the `frontend` job (there is currently no timeout). Patch: `patches/10-1.diff` (`git apply --check` passed; not run in CI).

### 3. Frontend bundle: all 10 languages are loaded eagerly (~698 KB JSON) — medium (measurement missing)
`src/lib/i18n.svelte.ts:10` `import.meta.glob("../locales/*/*.json", { eager: true })`. Result: `dist/assets/file-manager-*.js` is 944 KB; ~698 KB of it is locale JSON (ar 85, de 69, en 61, es 68, fr 71, id 62, pt-BR 67, ru 95, tr 62, zh-CN 59 KB; minified with `json.dumps`). The chunk is a `modulepreload` in `index.html`, so it is downloaded and parsed at startup; a user uses one language. Suggestion: `eager:false` + dynamic import for the active language (and `en` as the fallback). Expected: ~600 KB less JS parsing/memory; the startup time gain in WebKit was not measured (in Node, V8 initial compile is ~20 ms, lazy; not representative). Risk: the synchronous i18n API becomes async (`t()` must be loaded before the first paint); tests are affected. This file may fall into another agent's area; the coordinator should check for conflicts. No patch written (the code change is broad).

### 4. Rust dependencies: no removable direct dependency — info
Every direct dependency was verified in `src/` with grep: aes (`importers.rs`), sha2 (`importers.rs`, `ssh.rs`), serial2 (`serial.rs`), rustls/rustls-pki-types/rustls-native-certs (`ftp.rs`), argon2/chacha20poly1305/keyring (`vault.rs`, `keygen.rs`), portable-pty (`local.rs`), gtk (`lib.rs`, `sftp.rs`), 7 tauri plugins (`lib.rs`), uuid, zeroize, serde_json are all in use. Features:
- suppaftp `deprecated`: REQUIRED. `connect_secure_implicit` depends on it (`ftp.rs:850`; source `tokio_ftp.rs:224`). Removing it breaks the build; not tried.
- russh `flate2`: REQUIRED. The compression option at `ssh.rs:1288-1292` uses `russh::compression::ZLIB*`; zlib negotiation does not work without flate2.
- tokio features (`fs`, `net`, `io-util`, `time`, `macros`, `sync`, `rt-multi-thread`): each is used by `tokio::fs` (ftp.rs), `tokio::net` (forward/telnet), `tokio::io` (forward/external_edit), `select!/test` etc.
- rustls `tls12`: `ftp.rs:135` needs `verify_tls12_signature`. keyring features: on Linux `sync-secret-service`+`crypto-rust`, the others compile only on their own OS.
So there is no removal suggestion to show "proof of removal with cargo check" (no fake gain was invented).

### 5. Multiple versions / transitive weight — info, low priority
`cargo tree -d`: aes 0.8/0.9, sha2 0.10/0.11, hmac, digest, cipher, block-buffer, crypto-common, cbc, hkdf, getrandom (0.2/0.3/0.4), zbus 5/6, syn 2/3, thiserror 1/2, dirs 6/7, nix 0.28/0.31, indexmap 1/2, hashbrown ×3, rand 0.8/0.10, bitflags... Sources:
- aes 0.8 + sha2 0.10 are direct dependencies (`importers.rs`) and are also already pulled in by keyring→dbus-secret-service (on Linux); russh uses aes 0.9/sha2 0.11. Moving the direct dependency to 0.9/0.11 does not remove the old version from the tree on Linux (keyring keeps it); it does on Windows/macOS. Note: a version upgrade is not recommended, this is only a record.
- two zbus versions: `tauri-plugin-notification`→notify-rust→zbus 6, the same plugin + `single-instance`→zbus 5. We cannot control this (plugin versions).
- `dbus` + `libdbus-sys` (keyring `sync-secret-service` and tao) require the system libdbus on Linux. `async-secret-service` (zbus) is a different design; I do not suggest changing the crypto/secret store path.
- `reqwest`/`hyper`/a second TLS stack come only from `tauri-plugin-updater` (ring is shared, no openssl, no aws-lc: good).

### 6. Cargo profile / toolchain — info
`[profile.release]`: `lto = true` (fat) + `codegen-units = 1` + `opt-level = "s"` + 20 crypto crates at `opt-level = 3`. The build time is expensive, but the size/speed trade-off is deliberate; a time/size experiment with `lto = "thin"` was not measured (release builds are forbidden). There is no `.cargo/config.toml`; `lld` (`/usr/bin/lld`) and `clang` are on the machine, `mold` is not. For local development `-C link-arg=-fuse-ld=lld` may speed up incremental linking, but since `cargo check` does not link there is no measurable gain here; not measured. Not recommended/cosmetic.

### 7. CI: other observations — low priority
- The `preflight` job in `release.yml` reruns the same gates as `ci.yml` (audit, check, test, build, deny, fmt, clippy, test --lib) on the same version and holds up the 4 platform builds (`build.needs: preflight`). Since the tag is code that already passed CI on main it is a duplicate; but CI may not be green before the tag, so it may be a deliberate safety net. Because a draft (`releaseDraft: true`) is used it would be possible to run preflight and the build in parallel, but `releaseBody` depends on the notes; the decision is the coordinator's.
- The `ci.yml` Linux job sets up Docker Buildx + build-push (with a GHA cache); `ui-e2e.yml` builds the same image with a plain `docker build` (no cache). A minor duplication.
- `ui-e2e.yml` fully builds the debug app with a separate rust-cache key (`ui-e2e`); the build is duplicated with the `ci.yml` Linux job (different profile/command: `tauri build --debug`). There is a cache.
- `node-version: lts/*` is not pinned (reproducibility); the `audit` and `frontend` jobs have no timeout (added for `frontend` in the patch).
- `cargo-deny` is in both `ci.yml:audit` and `release.yml:preflight`; `deny.toml` has `multiple-versions = "warn"` (does not fail).

### 8. npm: no unused packages; font weights — low priority
- `selenium-webdriver` is used only in `e2e-ui/helpers.mjs` (devDependency, does not enter dist). Every other dependency/devDependency is imported/used (`@xterm/*` 5 addons + core, plugin-*, jsdom, @testing-library/svelte, tailwind+vite plugin, the @tauri-apps/cli `tauri` script).
- Fonts: variable (wght) Geist and Geist Mono, no italics; 11 woff2 under `dist/assets` ≈ 155 KB (Geist latin 29.4; Mono latin 23.1; latin-ext 16.5; cyrillic 15.1; ...). The `vietnamese` (8.0+7.7 KB) and `cyrillic-ext` (7.4+6.2 KB) subsets are not needed for the locales (ar/de/en/es/fr/id/pt-BR/ru/tr/zh-CN) but terminal content falls back to the fallback font; ~29 KB gain, cosmetic. Before removing them, the imports at `app.css:3-4` would need to be converted to the subset CSS files. Not recommended.
- JS: `file-manager` 945 KB (see finding 3), `xterm` 505 KB, `index` 197 KB, `settings` 57 KB; CSS 88 KB.

### 9. Known advisories (manual scan of Cargo.lock) — not verified
There is no cargo-audit; I did not access the database. Only notes to watch, none verified:
- `rsa 0.10.0` (russh `rsa` feature): `rsa` had a Marvin timing attack in the past (RUSTSEC-2023-0071, <=0.9.x); the status in 0.10 was not verified.
- `ssh-key 0.7.0-rc.12`, `aes-gcm 0.11`, `ed25519-dalek 3.0.0`, `curve25519-dalek 5.1.0`: a pre-release (rc) crypto chain; pinned to russh 0.65.4, for information.
- `rand 0.8.8` + `rand_core 0.6.4`: old branches (keyring/dbus side); advisory status not verified.
- `glib 0.22.11`/gtk 0.19: current gtk-rs; the old gtk3 advisories do not seem to apply to this version but this was not verified. `cargo-deny` is already in CI (`yanked = "deny"`).
- No version upgrade was recommended.

## Patch files
- `benchmarks/findings/patches/10-1.diff`: `ci.yml` (only audit on the scheduled run, Rust jobs not tied to frontend + empty dist placeholder, frontend timeout).
