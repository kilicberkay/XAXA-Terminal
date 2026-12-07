# 06 — Svelte 5 / frontend performance review

Baseline: v0.9.0 (d0270e3). Scope: components under `src/`, `lib/*.svelte.ts` stores, helpers, styles, `vite.config.ts`.
Measurements were taken under `flock bench.lock`; the machine was shared with other agents.

## Baseline (worktree, v0.9.0)

| Command | Result | Wall time (3 runs) |
|---|---|---|
| `npm run build` | succeeded, 541 modules | 3.94 / 3.52 / 3.55 s (vite's own value 0.89–3.27 s) |
| `npm run check` (svelte-check) | 265 files, **0 errors, 0 warnings** | 3.17 / 3.08 / 3.11 s |
| `npm test` (vitest) | 51 files, **1289/1289 passed** | 10.92 / 11.03 / 11.04 s (first cold run: vitest Duration 14.47 s) |

Raw data: `benchmarks/results/06/timings.jsonl`, `build.log`, `check.log`, `test.log`. Script: `benchmarks/frontend/baseline.sh`.

### Bundle sizes (vite build, v0.9.0)

| Chunk | Raw | gzip |
|---|---|---|
| `file-manager-*.js` | **944.76 kB** | 273.19 kB |
| `xterm-*.js` | 504.82 kB | 131.29 kB |
| `index-*.js` | 197.34 kB | 58.63 kB |
| `settings-*.js` | 57.16 kB | 16.12 kB |
| `index-*.css` | 88.11 kB | 16.20 kB |
| Geist + Geist Mono woff2 (11 subsets) | 147 kB total | — (only the needed subset is loaded via `unicode-range`) |

`index.html` loads all four JS chunks at startup (`modulepreload`). The project has **no dynamic `import()` at all**; so the JS
loaded at startup = **1,704 kB** raw. Tauri serves local assets uncompressed: the gzip column is irrelevant here, parse cost is what matters.

## Findings (by importance)

### 1. Medium — the dictionaries of 10 languages are loaded at startup (~41% of the startup JS)
- **Where:** `src/lib/i18n.svelte.ts:10` — `import.meta.glob("../locales/*/*.json", { eager: true })`.
- **Problem:** The 35 section files of every language (698 kB of minified JSON in total) are embedded in the bundle and parsed and
  turned into objects at startup; only the active language + English (the fallback) are needed. Rolldown put them in the `file-manager` chunk: the chunk
  is 944 kB because of the dictionaries, not the file manager.
- **Evidence (JavaScriptCore = the Tauri engine on Linux, `/usr/lib/webkit2gtk-4.1/jsc`):**
  - Dictionary data parse+run, 15 runs ABAB (`benchmarks/results/06/locale-jsc.json`):
    10 languages process time median **23.6 ms** (min 21.3, max 26.8, sd 1.5) — en+tr **13.2 ms** (min 11.5, max 17.8, sd 1.9);
    in-file evaluation 6.79 ms → 1.57 ms.
  - Chunk pre-parse (`checkModuleSyntax`, median of 9 repetitions): `file-manager` 870 kB **6.76 ms** → after the patch 302 kB **4.63 ms**
    (+ the `tr` chunk 0.28 ms). `benchmarks/results/06/chunk-parse-jsc.json`, `patched/chunk-parse-jsc.json`.
- **Suggestion / patch `patches/06-1.diff`:** English stays embedded; other languages are loaded lazily through `src/locales/<lang>/index.ts` (a one-liner that
  merges the language's sections), **one request** per language. `loadLocale()` + a `ready` promise; `main.ts` does `await ready` before the first
  paint (no jump/flash from English to the language). When the language changes, `$effect` loads the relevant dictionary; until it loads the
  previous language/English is shown. A load error stays in English and retries on the next selection.
  - Tests: `test-setup.ts` and the helpers that use `resetModules` (`test-utils.loadApp`, transfers/externalEdits/updates/i18n)
    wait for `ready`. New tests: lazy loading + English fallback; every language folder has an `index.ts` loader
    (`AVAILABLE` = dictionary folders).
  - Verified (on the patched copy): `svelte-check` 0 errors/0 warnings, `vitest` **1291/1291**, `vite build` succeeded.
- **Measured gain:** startup JS 1,704 kB → **1,061 kB** (English user), +62 kB chunk for Turkish; in JSC about
  **7–10 ms** less parse+run at startup, and the dictionary objects of 9 languages are not held in memory (memory difference not measured).
  The effect on real application startup time was **not measured** (release binary/WebDriver measurement is Agent 07's area).
- **Risk:** low–medium. `main.ts` uses a top-level `await` (target es2022, WebKitGTK supports it). Whoever adds a new language
  must copy `index.ts`; if they forget, the new test catches it. The language note in CONTRIBUTING.md should be updated to include this step
  (not in the patch).

### 2. Low — `manualChunks` does not do the expected job
- **Where:** `vite.config.ts:20-29`.
- **Problem:** The `text-editor`, `file-manager`, `settings` chunks are all `modulepreload`ed at startup because they are statically imported;
  the split defers nothing. The `text-editor` chunk is never produced (merged), and the Svelte runtime also landed in the
  `file-manager` chunk. Harmless but misleading.
- **Suggestion:** Either remove it or really lazy-load. Lazy-loading candidates (`SettingsDialog` 57 kB, `TextEditor`+`highlight`
  ~23 kB source, `SshConfigImport`, `ProfileDialog`): JSC pre-parse is 0.90 ms for `settings`; the total gain is estimated at ~1–2 ms,
  and `{#if open}` + `{#await import()}` would change focus/animation behavior. **Not worth it; no patch.**

### 3. Info — FilePane `$state` → `$state.raw` brings no gain (suggestion withdrawn)
- `FilePane.svelte:76 entries` and `FileManager.svelte:116-117` are only assigned as a whole; the deep proxy looked unnecessary.
- Micro-benchmark (`benchmarks/frontend/view.*`, vitest+svelte compiler, 7 repetitions ABAB, `results/06/filepane-view.json`):
  load+filter+sort of 50,000 entries `$state` 119.0 ms vs `$state.raw` 117.3 ms; re-sort 115.3 vs 118.2 ms; at 1k/10k the difference is
  within noise too. All of the cost is the `Intl.Collator` sort. **No change recommended.**
- The large-folder path is already good: a virtual list above 200 rows (`VIRTUAL_THRESHOLD`, `OVERSCAN`), filtering with a 100 ms delay. No extra
  virtualization is needed; the transfer list and command palette have small data (`allItems` is never computed while the palette is closed).

### 4. Info — timer/listener/effect audit: no leak found
All `setInterval`/`setTimeout`/`addEventListener`/`ResizeObserver`/Tauri `listen` uses were scanned:
- `App.svelte:68` idle-lock 10 s interval — cleaned up, cheap.
- `TerminalPane.svelte:358` 500 ms countdown only while `tab.reconnect` runs; cleaned up.
- `ServerStats.svelte:38` 5 s polling only while the tab is active + the window is visible + connected; an in-flight request is awaited.
- `updates.svelte.ts:109-110` daily check (for the module lifetime, deliberately).
- Hidden tabs: the WebGL context only in the visible panes of the active tab (`webglEligible`); a hidden file manager does not poll.
- Terminal hot path: output goes directly to `term.write` through a binary `Channel<ArrayBuffer>`; no per-line reactive write
  (`scrolledUp` is a no-op on the same value).
- The session-save effect (`app.svelte.ts:1591`) reads only layout/order/profile fields; title/cwd changes do not trigger it; 500 ms
  debounce.
- `svelte-check` 0 warnings; no exported but unused symbol found (scanned with a script).

### 5. Info — test time
`vitest` uses a separate worker per file (51 × ~327 ms); vitest itself suggests `isolate: false` for a gain of ≥2 s. Because tests use `resetModules`
and module state it is risky; not recommended.

## Patches
- `benchmarks/findings/patches/06-1.diff` — lazy language loading (`git apply --check` passed at the worktree root).

## Reusable scripts
- `benchmarks/frontend/baseline.sh` — build/check/test times (`LC_ALL=C`).
- `benchmarks/frontend/locale-jsc.py` — dictionary parse cost in JSC, ABAB.
- `benchmarks/frontend/chunk-parse-jsc.js` — `jsc chunk-parse-jsc.js -- dist/assets/*.js`.
- `benchmarks/frontend/view.svelte.ts`, `view.bench.test.ts`, `vitest.config.ts` — FilePane derivation micro-benchmark.

## Note
The patched copy's build/test times (`results/06/patched/timings.jsonl`: build ~1.0 s, test ~6.6 s) were measured on a separate
copy on tmpfs; because of the disk and cache difference they are **not comparable** with the baseline and must not be presented as a gain.
There is no measurement corrupted by "No space" (scanned in the logs).
