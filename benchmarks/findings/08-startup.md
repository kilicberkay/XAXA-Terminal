# Agent 08 — Startup, bundle and binary optimization

Baseline: v0.9.0 (d0270e3), branch perf/audit-0.9.1. Machine load was high (load avg 8–45, other agents' builds);
all timing measurements were taken under `flock bench.lock`, binaries were run interleaved ABAB.

Scripts (`benchmarks/startup/`):
- `startup.py`: startup measurement under Xvfb, with a temporary HOME/XDG and a **private D-Bus session** (window and driver modes,
  cold/warm, ABAB). The private D-Bus is mandatory: the single-instance plugin claims a name on the session bus; if a XAXA is open in the
  real session, the measured process hands over to it and exits. At the end the script shuts down the portal/a11y/ksecretd processes that were activated.
- `build-profile.sh`: builds an alternative release profile with `--config` without touching Cargo.toml (custom-protocol on,
  the same embedded dist as `tauri build`), records time/size.
- `bundle-attrib.mjs`: attributes the bytes in each JS chunk to source packages via the sourcemap.

Raw results: `benchmarks/results/08/` (`bundle-attrib.json`, `build-*.time`, `startup-*.json`, `flood-*.jsonl`).
Patch: `benchmarks/findings/patches/08-1.diff` (lazy loading of languages + tests).

## Measurement summary

### Startup (driver mode, 4 binaries ABAB, 10 cold + 10 warm runs; median, ms)
`t=0`: WebDriver `POST /session` (the app process is started). `window`: the X window was mapped (xdotool, 2 ms polling).
`DCL`/`ready`: since the page's timeOrigin (WebKit rounds to ms). `ready` = `#lock-new-pw` painted, i.e.
`vault_status` IPC reply + first paint. `blank window` = FCP − window mapping.

| binary | state | window | DCL | FCP (from t0) | ready (from t0) | blank window |
|---|---|---|---|---|---|---|
| base (current profile) | cold | 130.8 | 69 | 303.9 | 320.1 (sd 8.2) | 172.2 |
| base | warm | 96.3 | 68 | 267.4 | 283.7 (sd 7.4) | 171.3 |
| o3 | cold / warm | 131.8 / 96.2 | 68.5 / 68 | 304.0 / 267.3 | 321.0 / 283.7 | 171 |
| thin LTO | cold / warm | 132.1 / 97.4 | 69 / 68 | 303.6 / 268.1 | 321.1 / 284.7 | 172 |
| **lazyloc (patch 08-1)** | cold | 130.1 | **41** | **279.8** | **297.0** (sd 1.4) | **148.9** |
| **lazyloc** | warm | 95.9 | **41** | **245.7** | **259.1** (sd 2.1) | **149.0** |

Raw: `results/08/startup-driver.json`. "Cold" = fresh HOME/XDG (no WebKit cache) + the binary dropped from the page cache with
`posix_fadvise(DONTNEED)`; since shared WebKit/GTK libraries cannot be dropped without root, a fully cold
disk start was **not measured**. The driver overhead (WebKitWebDriver) is included in t0; the same load is common to all binaries.

### Release profile alternatives (`--config`, without touching Cargo.toml)
| profile | binary size | build (real / user CPU) | startup | terminal flood `seq 1 2000000` (render_ms, n=3) |
|---|---|---|---|---|
| current (`s`, fat LTO, cgu=1, crypto 3) | 13,894,968 B | 502 s / 348 s (heavy load, all dependencies) | baseline | 3932, 4233, 3989 (median 3989) |
| `opt-level=3` | 18,674,224 B (**+34 %**) | 154 s / 341 s | no difference (±1 ms) | 4688, 4555, 4955 (median 4688) |
| `lto="thin"` | 16,767,576 B (**+21 %**) | not measured cleanly (the first attempt stopped halfway when /tmp filled up, the rest took 55 s; total user CPU ≈ 350 s) | no difference | 4286, 4374, 4005 (median 4286) |

The flood measurement used Agent 07's `benchmarks/terminal/flood.mjs` script (the order is base→o3→thin in every round, fixed; since n=3
an order effect cannot be excluded). Raw: `results/08/flood-profiles.jsonl`. Build wall times are not comparable
because of machine load; user CPU times are close to each other (~340–350 s). The effect on SFTP transfers was **not measured**
(Agent 04's harness needs a separate test binary; since the crypto crates are already at opt-level 3 the expected difference is small).

### Bundle (vite build, `results/08/bundle-attrib.json`)
| chunk | bytes | contents |
|---|---|---|
| `file-manager-*.js` | 944,811 | **~725 KB unmapped = the JSON dictionaries of 10 languages**, the Svelte runtime (53 KB), `app.svelte.ts`, i18n, @tauri-apps/api, the real file manager (~60 KB). The name is misleading: rolldown gathers common dependencies into this manual chunk. |
| `xterm-*.js` | 504,870 | xterm 331 KB, webgl 112 KB, search 32 KB, unicode11 25 KB |
| `index-*.js` | 197,385 | app components |
| `settings-*.js` | 57,208 | settings/security |
| CSS | 88,110 | Tailwind + xterm.css |
| woff2 (11 files) | 146,868 | Geist + Geist Mono: latin, latin-ext, cyrillic, cyrillic-ext, vietnamese, (mono) symbols2 |

All four JS chunks are `modulepreload` / static imports in `index.html`: `manualChunks` only splits the files,
none is lazy → 1,704,274 B of JS is parsed at startup. After patch 08-1: 1,090,495 B + the active language's
chunks (~65–100 KB), i.e. **−32%…−36%**.

Fonts: `@fontsource-variable` defines a separate `@font-face` per subset with `unicode-range`; WebKit loads only the file of the
range in use, so unused subsets have no startup cost, they only add ~147 KB to the binary
(embedded with brotli). The Cyrillic subsets are needed for `ru`. Geist has no Arabic or CJK glyphs: `ar` and `zh-CN`
are drawn with the system fallback font (a functional matter, not performance). The Vietnamese subsets (15.7 KB) are useful for
remote file names/terminal content even though it is not a UI language; removing them is not recommended.

## Findings (by importance)

### 1. All languages arrive on first load: ~25 ms and 614 KB of JS wasted at startup — RECOMMENDED (patch 08-1)
- **Where**: `src/lib/i18n.svelte.ts:10` `import.meta.glob("../locales/*/*.json", { eager: true })`.
- **Root cause**: the eager glob puts 35 section files for each of 10 languages (≈751 KB raw JSON, ≈700 KB of JS object literals) in the main
  graph; only one language (+ the English fallback) is used.
- **Suggestion**: only `en` is eager; other languages are lazy via `import.meta.glob(..., { import: "default" })`; `loadLocale()`
  awaits the active language before mount in `main.ts` (no English flash), and `$effect` loads it when the language changes. `dicts`
  is reassigned with `$state.raw`, so `t()` callers re-render when it loads. On error the English fallback stays,
  and the next call retries.
- **Measured gain** (real app, embedded dist, 10+10 runs): DCL 69 → 41 ms (−28 ms, −40%); UI ready
  320 → 297 ms cold, 284 → 259 ms warm (**−23…−25 ms, ≈ −8%**); blank window time 172 → 149 ms. Agent 06's
  jsc measurement (evaluation only ≈5 ms) understates the gain in real WebKit.
- **Cost**: the binary grows by 177 KB (14,072,632 B; 315 small files compress worse in brotli). `manualChunks` was tried for a single chunk per
  language: rolldown produced a 50-byte facade file for each dynamic import, no gain, not included in the
  patch.
- **Risk**: medium-low. `t()` stays synchronous; the first paint waits for the active language. When switching languages, until the chunk arrives
  (local `tauri://`, a few ms) texts may appear in English. Tests: a fresh i18n instance after `vi.resetModules()`
  does not know the Turkish dictionary → `freshModules()` was added to `test-utils.ts` (5 test files), `test-setup.ts` preloads tr,
  1 new test for lazy loading. Evidence: on the patched copy `vitest run` 51/51 files, 1290/1290 tests passed (baseline 1289);
  `svelte-check` 0 errors.

### 2. The window shows ~170 ms before the content (blank window) — UX, low-medium priority, no patch
- **Where**: `src-tauri/src/lib.rs:335` `show_main_window` inside `setup()` (`visible: false` in the conf).
- **Evidence**: median 171 ms between window mapping and FCP (cold/warm the same, in all profiles). With a dark theme the default
  background is white, so this appears as a "white flash" (not verified visually, no screenshot was taken in Xvfb).
- **Suggestion**: (a) least code: set the `tauri.conf.json` window `backgroundColor` to the app's page color; or
  (b) have the frontend show the window after the first paint (`getCurrentWindow().show()`, `core:window:allow-show` permission)
  with a fallback timer on the Rust side (so the window does not stay invisible if the frontend errors). It does not shorten the time, it
  fixes the perception. Risk: in (b), an invisible window if the fallback timer is forgotten.

### 3. Release profile: the current setting is right — DO NOT CHANGE
- `opt-level=3`: binary +34%, no difference at startup, no speedup in the terminal flood (at n=3 the opposite, 17% slower; an order
  effect cannot be excluded). `lto="thin"`: +21% size, no measurable benefit. The crypto on hot paths is already at opt-level 3.
- Side note: `.eh_frame` is 1.0 MB (despite `panic=abort`); removing it breaks backtraces, not recommended.

### 4. The backend startup path is already cheap — no change needed
- `setup()` (`lib.rs:321–338`): `vault::init` only reads the directory pointer (no vault decryption), `sftp::init` a small
  JSON, `external_edit::cleanup` a synchronous directory removal (normally empty), `clean_drag_cache` async. The keyring
  (`keyring`, Secret Service) is used at startup only inside `vault_unlock_remembered` if "remember" is on, in `spawn_blocking`.
  `tray_host_available` (D-Bus `call_sync`, 250 ms timeout) runs only if `closeToTray` is on and on the main thread
  (`set_close_to_tray` is a synchronous command): a worst-case 250 ms freeze if the SNI watcher hangs; low priority.
- Window mapping is ~96 ms from t0 (warm); most of this is GTK/WebKit initialization, not application code.
- Note: on the private D-Bus session, startup activates the portal, a11y and ksecretd services; ksecretd is thought to be requested by the portal,
  not the app (not verified). In a real session they are already running.

### 5. Lazy-loading the xterm and settings chunks — low priority
- The xterm chunk (505 KB) is not needed on the lock/main screen but by Agent 06's jsc measurement its parsing is ≈5 ms;
  converting the static import at `TerminalPane.svelte:35–40` to async would change the terminal creation flow. The gain/risk
  ratio is low; but it is worth re-measuring after the language patch is applied (part of the 41 ms DCL).

## Out of scope / not measured
- A fully cold disk start (dropping the page cache needs root).
- The effect of the profile alternatives on SFTP transfer speed.
- `npm run build` did not write to the worktree `dist/` (the baseline build embedded it); the artifacts were produced in a scratch directory.
- Binaries: `~/.cache/xaxa-perf-targets/bin-08/` (outside the repo).
