# 07 — RAM, CPU and resource management (process tree measurement)

Baseline: v0.9.0 (d0270e3), `benchmarks/bin/baseline/xaxa-terminal` (tauri build --no-bundle, custom-protocol).
Environment: Xvfb 1600x1000x24 (`GDK_BACKEND=x11`, no GPU, Mesa software GL), HOME/XDG_* temp folder, `SHELL=/bin/sh`,
tauri-driver + WebKitWebDriver (e2e-ui/helpers.mjs helpers), update check off (no network).
Measurement via `/proc/<pid>/{status,smaps_rollup,stat,fd}`; process tree = app + WebKitWebProcess + WebKitNetworkProcess + shells.
All runs under `bench.lock`. The machine is shared (other agents use CPU), so timings are noisy.

**PSS note:** PSS divides shared library pages by the number of processes sharing them. Because other agents' WebKit
instances were opened and closed at the same time, PSS moved by ±100 MB from run to run (282 MB in the smoke run, 377 MB in run1, RSS 550 MB in both).
In the comparisons **USS** (Private_Clean+Private_Dirty, unaffected by other processes) is therefore also given (run2 onward).

## Measurement summary (baseline)

| state | app (Rust+GTK) | WebKitWebProcess | WebKitNetworkProcess | total |
|---|---|---|---|---|
| fresh start, no tabs: PSS / USS MB | 123 / 85 | 218 / 178 | 37 / 27 | **377 / 290** (RSS 554) |
| 1 local tab open: PSS / USS MB | 122 / 85 | 259 / 218 | 36 / 27 | **419 / 331** (+ sh 1.5) |
| threads / fd (no tabs) | 46 / 56 | 56 / 38 | 12 / 27 | 114 / 121 |
| idle CPU, no tabs, 60 s | 0.02 % | 0.00–0.02 % | 0 | **0.02–0.03 %** |
| idle CPU, 1 tab, cursor blinking (default), 60 s | 0.17 % | 0.63 % | 0 | **0.80–0.86 %** |
| idle CPU, 1 tab, `cursorBlink:false`, 60 s | 0.13 % | 0.17 % | 0 | **0.30 %** |

Time to the lock screen: 574–667 ms (including the WebDriver session; 3 runs). Per-tab cost: web +~40 MB USS
(xterm + WebGL), app +3 threads (reader, writer, waiter) and +4 fd; it returns when closed.
Raw data: `benchmarks/results/07/run1-default.json`, `run2-noblink.json`, summary `summary.md`.

## Findings (by importance)

### 1. With local PTY output, app and webview memory blow up — local.rs:498-517 (High, patch: 02-1)

- **Problem:** With `seq 1 5000000` (38.9 MB) output the shell finishes in 1.6 s but the frontend settles after 13 s. During this
  the app process rises to 514 MB (PSS), WebKitWebProcess to 1.4 GB; total tree ~1.9–2.0 GB. Even 10 s after the tab closes
  the app holds 420 MB USS (fresh: 85 MB).
- **Root cause:** the reader thread sends every `read()` result with a separate `Channel::send`. By Agent 02's measurement PTY
  reads average ~240 bytes (`results/02/pty_chunks.jsonl`). Tauri 2.13 turns raw bodies under 1 KiB into a separate
  `eval` script in the webview, and puts larger ones in an unbounded `ChannelDataIpcQueue` (`tauri-2.13.0/src/ipc/channel.rs:36-38, 47-104`).
  Since there is no backpressure on the reader, hundreds of thousands of scripts/queue entries accumulate much faster than the webview consumes them.
  The accumulated memory is retained by glibc in the app (it stays at the peak value).
- **Suggestion:** `benchmarks/findings/patches/02-1.diff` (Agent 02: 8 ms / 64 KiB batching + a bounded `sync_channel(64)`). I built this
  patch in a separate copy (`~/.cache/xaxa-perf-targets/target-07`) and measured it ABAB in the same scenario:

| run (seq 1 5000000) | settle ms | peak app PSS MB | peak web PSS MB | peak total MB | total USS MB on close | app+web CPU-s |
|---|---|---|---|---|---|---|
| base 1 | 13,119 | 514 | 1,445 | 1,964 | 1,078 | 28.5 |
| **02-1 1** | **4,481** | **123** | **553** | **711** | **559** | **4.7** |
| base 2 | 13,132 | 487 | 1,378 | 1,887 | 708 | 26.5 |
| **02-1 2** | **4,471** | **123** | **498** | **656** | **505** | **4.7** |

  So peak memory drops ~2.8x, the time for the frontend to finish drops ~2.9x, CPU drops ~5.8x; the app process does not grow at all on large output
  (it stays at 80–84 MB USS even with 6.9 MB of output, 140–250 MB in the baseline).
- **Risk:** low–medium: the 8 ms extra delay occurs only after the first chunk; not measured on interactive echo (Agent 02/01's scope).
- **Evidence:** `results/07/ab-{base,patch}-{1,2}.json`, `ab-big-summary.md`; unedited baseline: `run3-big5m.json`;
  full patched run (idle, 20 cycles, repeated large output): `run5-patch02-1.json`; no regression (fd/threads/idle CPU the same).

### 2. The memory retained in the app process is allocator retention, not a leak (Info)

- When the 6.9 MB output is repeated 6 times on the baseline (open tab → `seq 1 1000000` → close), app USS fluctuates 147 → 109 → 175 → 198 → …
  and does not grow linearly. With `MALLOC_ARENA_MAX=2` it stays flat at 194 → 197 → 197 MB (`run4-arena2.json`).
  So the peak is held in the glibc arenas; it does not give it back but does not grow each time. `MALLOC_ARENA_MAX=2` did not
  lower the peak meaningfully (188 vs 194–200 MB), so it is not recommended. The root fix is finding 1 (with 02-1 the app does not grow at all).

### 3. WebKitWebProcess releases memory late after tab open/close and large output (Medium, measured; no code patch)

- 60 tab open/close (`run1`): web PSS ~+0.35 MB per cycle, +40 MB over 60 cycles (the same slope in both halves). In two 20-cycle
  runs (`run2`, `run5`): +3.5–3.7 MB/cycle in the first 10 cycles, then flat or a slight decline. On repeated large output web USS
  drops by 160 MB in one step (`run5` bigRepeat 1) or 260 MB (`run1` bigRepeat 6). Since `gc()` could not be called in the page it could not be
  told apart for certain, but the sudden drops suggest this comes from JS GC timing (the JSC garbage collector); there is no evidence of a retained
  `Terminal` object. On the code side the TerminalPane cleanup is complete (`term.dispose`, `webgl.dispose`,
  `ro.disconnect`, event listeners, `termClose`); when the Rust side of a Tauri `Channel` is dropped, it deletes its callback with an `end` message.
- **Suggestion:** none (no measurable leak). With a longer run (≥300 cycles) the plateau would be confirmed; not measured.

### 4. Cursor blinking is most of the idle CPU (Low)

- With 1 tab open, idle total is 0.80–0.86%, with `cursorBlink:false` 0.30% (web 0.63% → 0.17%). The difference is the cursor's 600 ms
  redraw; measured with software GL in Xvfb, it may be lower on a real GPU (not measured). The default `cursorBlink: true`
  (settings.svelte.ts:92) is common terminal behavior; changing it is a UX decision. It applies while the window is focused.

### 5. No resource leaks: fd, threads, processes (Info, positive)

- At the end of 60 tab open/close: app fd 57 → 57, web fd 38 → 38, total threads 114 → 110 (settled), leftover shell processes 0,
  no zombies. On closing, the thread count is 45 after 400 ms and 43 after a few seconds: the 2 s SIGKILL thread of `LocalTerm::close`
  (local.rs:364) finishes as expected.
- When the tab closes after large output the app goes 60 → 57 fd, 46 → 43 threads.

## Static audit (timers, maps, processes)

Periodic jobs, all bounded or conditional:
- `App.svelte:68` auto-lock `setInterval` 10 s (cheap comparison). `updates.svelte.ts:109-110` once after 10 s + every 24 hours.
- `TerminalPane.svelte:358` 500 ms countdown, only while `tab.reconnect` exists. `ServerStats.svelte:43-69` `setTimeout` chain,
  only on the active+visible SSH tab; `inflight` prevents overlap.
- `external_edit.rs:21,571` 1 s polling per edit, stops when the edit ends. `sftp.rs:158` rate-limit wait (200 ms slices).
- Measurement: with no tabs, 2–3 CPU ticks in total over 60 s (0.02–0.05%), practically no wakeup source.

Maps and lifetimes: `Terminals` (term.rs) is removed with `finished`/`term_close`; `session_log::DETACHED` is pruned on every insert with
`retain(!is_finished)`; SSH `close_conn` (ssh.rs:732-744) clears the sftp/forward/stats/external_edit records together;
`ftp.sessions` is removed with `ftp_disconnect`, which the frontend calls when the tab closes (app.svelte.ts:620, 1249, 1263).
`sftp.parts` is persistent on purpose (to resume a partial transfer). The frontend maps (`notify.ts` wait-time pruning,
`earlyTermExits` 30 s, `wakers`, `profileWaiters`, `paneReconnecting`) have removal paths. No unboundedly growing map was found.

Low priority (no hot-path evidence, no patch):
- `ssh.rs:2043` `flush` allocates a `Vec::with_capacity(64 KiB)` on every send; even for a single key echo a Vec with 64 KiB capacity
  goes to the queue (or to eval if under 1 KiB). Transient; its measurable effect was not tested in this work (no SSH run was made).
- There is no backpressure to the webview on SSH output either (Agent 02 finding 3); memory with large SSH output was **not measured**. Since it batches at 64 KiB
  it is not expected to be as bad as the local baseline, but the Tauri queue is unbounded.

## Not measured

- WebGL memory and CPU under a real GPU / Wayland (only Xvfb + software GL).
- Idle CPU and keepalive cost with an open SSH/SFTP session; FTP/telnet/serial.
- A long ≥300-cycle leak run; JS heap snapshots (the WebKit inspector could not be opened via WebDriver).

## Scripts and raw data

- `benchmarks/resources/measure.mjs`: starts the app in isolation with Xvfb + tauri-driver (its own port); fresh, idle (no tabs/1 tab),
  N tab open/close, large output (`seq`, completion via a flag file), repeated large output. Options: `--app --out --cycles --idle --big --bigRepeat --settings '<json>' --port`.
- `benchmarks/resources/analyze.py`: JSON → markdown tables and cycle slope (first/second half).
- `benchmarks/resources/ab-big.sh` + `ab_summary.py`: baseline/patched ABAB large-output comparison.
- `benchmarks/results/07/`: `run1-default` (60 cycles, 6 repetitions), `run2-noblink`, `run3-big5m`, `run4-arena2` (`MALLOC_ARENA_MAX=2`),
  `run5-patch02-1`, `ab-*`, `summary.md`, `ab-big-summary.md`.

To rerun:
```
flock <scratch>/bench.lock node benchmarks/resources/measure.mjs \
  --app benchmarks/bin/baseline/xaxa-terminal --out benchmarks/results/07/run.json --cycles 60 --idle 60 --big 1000000 --bigRepeat 6
python3 -I benchmarks/resources/analyze.py benchmarks/results/07/run.json
```

## After integration (benchmarks/bin/flow)

Binary: `benchmarks/bin/flow/xaxa-terminal` (output batching, equivalent to 02-1 + ack-based flow control, 4 MiB unacknowledged limit).
Baseline: `benchmarks/bin/baseline/xaxa-terminal`. ABAB under the lock, two runs each. Raw data `benchmarks/results/07/flow/`
(`ab-patch-*` and `life-patch-*` files = the flow binary). Scripts: `resources/ab-big.sh`, `resources/ab-life.sh`, `ab_summary.py`, `life_summary.py`.

### Large output: seq 1 5000000 (38.9 MB)

| run | shell ms | settled ms | peak app PSS MB | peak web PSS MB | peak total MB | total USS MB on close | app CPU-s | web CPU-s |
|---|---|---|---|---|---|---|---|---|
| base 1 | 1,629 | 12,058 | 495 | 1,357 | 1,860 | 905 | 11.9 | 15.1 |
| **flow 1** | 2,117 | **3,942** | **127** | **517** | **680** | **544** | **1.8** | **2.6** |
| base 2 | 1,627 | 13,104 | 509 | 1,386 | 1,915 | 1,031 | 12.3 | 15.3 |
| **flow 2** | 2,108 | **3,934** | **124** | **518** | **678** | **328** | **2.4** | **2.5** |

- The time for the frontend to finish drops from 12.1–13.1 s → 3.9 s (~3.2x), peak total memory ~2.8x, app+web CPU ~5.5x.
  The app process does not grow (127 MB peak, 85–87 MB USS on close; 407–425 MB remain in the baseline).
- The shell finishes at 1.6 → 2.1 s: flow control ties the producer to the webview speed (expected backpressure; the finish visible to the user
  is the "settled" column, which is also 3x shorter). Compared with 02-1 (4.47 s) settling is a bit shorter, peak memory at the same level.

### Lifecycle: 20 tab open/close + idle CPU (60 s)

| run | fresh USS MB | idle CPU no tabs % | idle CPU 1 tab % | web USS cycle 0→20 MB | app fd 0→20 | total fd | threads 0→settled | leftover shells |
|---|---|---|---|---|---|---|---|---|
| base 1 | 281 | 0.03 | 0.88 | 202→236 | 57→57 | 122→122 | 113→110 | 0 |
| flow 1 | 266 | 0.00 | 0.93 | 182→205 | 57→57 | 122→122 | 109→108 | 0 |
| base 2 | 272 | 0.02 | 0.86 | 196→225 | 57→57 | 122→122 | 111→108 | 0 |
| flow 2 | 261 | 0.02 | 0.98 | 176→202 | 57→57 | 122→122 | 110→110 | 0 |

- No fd, thread or process leak; +1 thread in the app per open tab (47 vs 46; the batcher), it returns on close.
- Idle CPU with no tabs is the same. With 1 tab open (cursor blinking) web is +0.08–0.12 points (0.68 → 0.76/0.80 %); a difference of
  ~5–7 ticks over 60 s, at the noise limit with two samples. Its source (e.g. the ack path) was not verified; since no data flows while idle, no ack is expected.
- **Conclusion:** no regression seen; the gain on large output is at the same level as 02-1 and is preserved.
