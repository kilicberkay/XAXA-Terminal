# Agent 05 — Terminal emulator and PTY performance

Baseline: v0.9.0 (d0270e3), release binary `benchmarks/bin/baseline/xaxa-terminal`.
Patched binary (05-1 + 05-2): `~/.cache/xaxa-perf-targets/target-05/release/xaxa-terminal`
(`cargo build --release --features tauri/custom-protocol` in a scratch copy; the shared target was not built).

## Output path (end to end)

| Layer | Local (local.rs) | SSH (ssh.rs) |
|---|---|---|
| Read | `reader.read(64 KiB)` on a separate thread (local.rs:499-516) | russh `ChannelMsg::Data` |
| Batching | **none**: every `read()` is one IPC message | 8 ms / 64 KiB (ssh.rs:2031-2090) |
| IPC | `tauri::ipc::Channel` + `InvokeResponseBody::Raw` | same |
| Transport (tauri 2.13 `ipc/channel.rs:302`) | <1024 B: `webview.eval("new Uint8Array([..JSON array..])")`; ≥1024 B: eval + a separate `fetch` round trip from JS (`plugin:__TAURI_CHANNEL__|fetch`) | same |
| JS (api.ts:309) | `Channel<ArrayBuffer>` → `new Uint8Array` → `t.write(b)` (TerminalPane.svelte:710-714) | same |
| Ordering | Channel messages are reordered in JS by `index`: order is preserved | same |
| Flow control | **none** (the reader does not wait for the webview) | **none** (the russh window is not held by the app) |

UTF-8 splitting is not a problem: bytes go to xterm as a `Uint8Array`, and xterm's own UTF-8 decoder keeps the state across
chunks (no conversion to string). Base64/JSON is only present in <1 KiB messages (JSON number array).

## Measurements

Environment: Xvfb, WebKitGTK (WebGL: Mesa llvmpipe, software), tauri-driver; isolated HOME; `flock bench.lock`;
A/B interleaved (ABAB), a fresh app process for each run. Noise is high (other agents are using the CPU).
Completion = time from Enter until the xterm parser reaches the trailing BEL (onBell → `ring-2`)
(`benchmarks/terminal/flood.mjs`). This means "all output has been written to xterm"; the last frame is drawn ≤1 frame later.

### `seq 1 2000000` (16.9 MB, after PTY onlcr), foreground tab, 3 runs each

| | median | min | max | WebKitWebProcess RSS peak (MiB) | app RSS peak (MiB) |
|---|---|---|---|---|---|
| baseline | **4105 ms** | 3811 | 4503 | 945 / 856 / 618 (+287…+613) | 333 / 289 / 220 |
| patch 05-1 (batching) | **986 ms** | 954 | 2920* | 619 / 587 / 567 (+240…+289) | 201 / 199 / 203 |

\* The 3rd patched run is an outlier (2920 ms), possibly from a concurrently running workload; the min-to-min comparison is 3811 → 954 ms (4.0×).
Raw: `benchmarks/results/05/ab-seq2M.jsonl`.

Background tab (the command waits 2 s, during which a new tab is opened; the measured pane falls back to the DOM renderer):
baseline **7277 ms** (1 run; ~1.8 times the foreground). The patched background run could not be measured (the BEL marker did not arrive within
15 min, the run was cancelled; the cause was not investigated, could be a bug in the measurement script).

### Reference (separate label; same machine, Xvfb, the shell's `time` real value, `benchmarks/terminal/reference.sh`)

These terminals read the PTY with backpressure; shell time ≈ the terminal's consumption time. It is not exactly the same
definition as the xaxa measurement (in xaxa the shell time cannot be measured because the reader applies no backpressure).

| `seq 1 2000000` | run 1 | 2 | 3 |
|---|---|---|---|
| alacritty | 0.534 s | 0.446 s | 0.447 s |
| konsole | 0.684 s | 0.700 s | 0.694 s |

Raw: `benchmarks/results/05/reference-seq2M.csv`.

### PTY read chunks (python, 64 KiB buffer, same pattern as local.rs) — `benchmarks/terminal/pty_chunks.py`

| command | bytes | read() count | mean | median | <1024 B |
|---|---|---|---|---|---|
| `seq 1 2000000` | 16.9 MB | 286,395 | 59 B | 34 B | 99.4 % |
| `yes \| head -c 200M` | 314.6 MB | 10,822,372 | 29 B | 14 B | 99.5 % |

(Locked repeat: seq 2M 256,124 reads, median 38 B; yes 50M 2,379,588 reads, median 15 B — `results/05/pty_chunks.jsonl`.)

With a fast reader, Linux PTY reads return tens of bytes. In Tauri the reader does an `eval` on every chunk, so in practice the
chunks are a bit larger, but a large number of messages is still produced, most of them <1 KiB (JSON number array + `eval`).

### `yes | head -c 200M` (314.6 MB after PTY onlcr), foreground, 1 run each, 900 s cap

| | completion | xterm "write data discarded" | WebKitWebProcess RSS peak | app RSS peak |
|---|---|---|---|---|
| baseline | **did not finish** (900 s; the screen froze on a `y` line after ~4 min, the `time` output, prompt and BEL never arrived; CPU idle) | **5,029,639** chunks discarded | **8.9 GB** | **4.6 GB** |
| patch 05-1 | **38.2 s** | 70 chunks discarded (≤ ~4.5 MB lost) | 0.70 GB | 0.20 GB |
| alacritty (reference, shell `time`) | 20.9 s | – | not measured | – |
| konsole (reference, shell `time`) | 29.4 s | – | not measured | – |

Raw: `benchmarks/results/05/ab-yes200M.jsonl`, `reference-yes200M.csv`. In the baseline the backend RSS reached 4.6 GB
(tauri `ChannelDataIpcQueue` pending fetch data), the webview 8.9 GB. From the user's perspective: a large `cat`/log
dump bloats the app by GBs and may never show the end of the output (the prompt).

## Findings (by importance)

### 1. No output batching in the local terminal: one IPC message per read (HIGH) — patch `patches/05-1.diff`
- Location: `src-tauri/src/local.rs:499-516`.
- Problem: every `read()` result goes straight to `on_data.send(Raw(buf[..n].to_vec()))`. Under heavy output the PTY returns
  chunks of ~14-60 bytes; each one becomes a `webview.eval` (a JSON array of ~4 characters per byte if small) or an eval + fetch
  round trip. The same problem was solved on the SSH path with 8 ms/64 KiB batching and forgotten for local.
- Recommendation: the reader thread puts chunks into a bounded queue (`sync_channel(256)`); a second thread
  merges them with `coalesce()`. The first chunk arriving while idle (key echo) is sent **without waiting**; while a stream is running, chunks are batched until 8 ms or
  64 KiB fills. The bounded queue stops the reader if the sender falls behind, applying backpressure to the PTY.
  `session_log::tee` is applied to the merged chunk (fewer calls, same content). The completion signal (`done_tx`) now arrives after the last
  chunk is sent; the waiter's 300 ms wait is kept.
- Measured: `seq 1 2000000` 4105 → 986 ms (median, 4.2×); WebKit RSS peak growth +287…+613 → +240…+289 MiB;
  app RSS peak 220-333 → ~200 MiB.
- Risk: Order is preserved (single consumer, single channel; the test compares the concatenation of 20,000 chunks byte by byte).
  No latency is added to interactive echo (the first chunk goes out immediately when idle). Extra latency during a stream ≤8 ms.
  Unit test: `local::tests::coalesce_batches_bursts_but_not_first_chunk`. The `local::` tests (PTY round trip,
  close, multiple sessions) passed on the patched copy.

### 2. No end-to-end flow control: memory grows without bound, xterm discards data above 50 MB (HIGH, data loss, design)
- Location: local.rs reader, ssh.rs `shell_reader`, telnet.rs:524, serial.rs:129 → Channel → `t.write(b)` (TerminalPane.svelte:713).
- Problem: the backend never waits for the webview. If the webview cannot keep up, data accumulates in three places: tauri `ChannelDataIpcQueue`,
  the JS Channel's queued pending messages, and the xterm `WriteBuffer`. In xterm 6.0.0, when pending data exceeds 5e7 bytes (50 MB), `write()` throws
  `"write data discarded, use flow control to avoid losing data"`; the Tauri Channel swallows this error (rethrows it in a microtask) and the **chunk is
  silently lost**. Measured: with seq 2M the WebKit process grew +287…+613 MiB (for 16.9 MB of data). Also, after Ctrl+C the queue takes seconds to drain.
- Loss measurement: 0 discarded for `seq 1 2000000`. For `yes | head -c 200M` the baseline discarded **5,029,639** chunks and never
  finished (backend 4.6 GB, webview 8.9 GB RSS); with 05-1 it finished in 38 s but still discarded **70 chunks**. So 05-1
  mitigates the problem largely but does **not** eliminate the loss entirely: flow control is needed.
- Recommendation (no patch written, multi-file/architectural): the classic xterm.js watermark pattern. JS accumulates consumed bytes with `t.write(chunk, () => acked += n)`
  and sends `term_ack(termId, bytes)` roughly every 256 KiB; the backend adds `in_flight: AtomicUsize` to `TermHandle`, and the reader/flusher
  waits with a `Condvar`/`Notify` while `in_flight > 4 MiB`. With SSH, the waiting reader fills the russh window and the server slows down
  (natural backpressure). 05-1 should be applied first (with fewer messages, ack traffic would otherwise be high too).
- Risk: Ack loss/tab close must not cause a deadlock (the wait must be cancelled on close).

### 3. Background tabs keep rendering with the DOM renderer (MEDIUM)
- Location: `App.svelte:206` tabs are hidden with `invisible` (visibility:hidden); `TerminalPane.svelte:810-839`
  releases the WebGL addon on an inactive tab → xterm falls back to the DOM renderer. xterm's IntersectionObserver
  pause does not see visibility:hidden (geometry does not change), so a hidden tab produces DOM rows on every frame.
- Measured: baseline background tab seq 2M 7277 ms, foreground 3811-4503 ms (1 run, noisy; the cost of opening the new tab
  is included).
- Recommendation: stop rendering in a hidden tab: e.g. `content-visibility: hidden` instead of `invisible` on the tab container,
  or `display:none` on the inactive tab's pane `host` (xterm pauses at zero size; `refit()` + `refresh` are needed when it comes back).
  Not verified; should not be applied without measuring (the ResizeObserver already ignores zero size inside `refit`, and `term_resize` also
  ignores zero size).

### 4. In SSH every key echo is held for 8 ms (LOW-MEDIUM) — patch `patches/05-2.diff`
- Location: `src-tauri/src/ssh.rs:2051-2062`. The first data chunk always waits for the 8 ms timer.
- Recommendation: if ≥8 ms have passed since the last send (idle), the chunk is sent immediately; behavior during a stream is the same.
- Gain: ≤8 ms per echo (since xterm draws with rAF, the effect on the user is 0-1 frames). Latency was **not measured**
  (no reliable input latency measurement was set up). The SSH e2e tests (`shell_open_write_read_exit`,
  `large_and_binary_output`, `multiple_shells_and_resize`, `concurrent_connections_independent_shells`) passed with the patch.

### 5. `term_write` is an async command: ordering of consecutive keys is not guaranteed (LOW, correctness, not measured)
- Location: `term.rs:73` `#[tauri::command(async)]`; in JS every `onData` is a separate `invoke` (app.svelte.ts:1070).
- Each call runs in a separate tokio task; the `try_send` order of two tasks is not
  guaranteed on a multi-threaded runtime. Rare in practice (IPC requests arrive in order, the work is short) but swapping is
  theoretically possible with fast typing/key repeat. Recommendation: make `term_write` a synchronous command (the work is only `try_send`, it does not block).
  Not reproduced.
- Also, if the queue is full (`err.term.busy`) the input is silently dropped (`catch(() => {})`), so a large paste may lose data.

### 6. Minor/low-priority observations (no hot-path evidence)
- `TerminalPane.svelte:692` `onLineFeed(updateScrolled)` runs on every line (cheap if the $state value is the same);
  `onScroll` is already triggered on output scrolling, so `onLineFeed` may be unnecessary. Not measured.
- `telnet.rs:524` and `serial.rs:129` do no batching; no problem is expected at network/serial speeds.
- Resize: ResizeObserver 60 ms debounce + only changed sizes are sent — fine.
- WebGL: only the visible panes of the active tab; clean fallback to DOM on context loss; permanent fallback via
  `webglFailed` on load failure — fine. Dispose: `term.dispose()` also releases loaded addons,
  `webgl?.dispose()` first; the Channel listener is silenced with a `disposed` flag when the component closes and the backend releases the channel with
  `term_close` — no leak seen (no memory measurement was done).
- scrollback default 10,000 (limited to 1,000-100,000) — fine.

## Scripts
- `benchmarks/terminal/flood.mjs` — real app, Enter→BEL time, RSS peak, xterm discard count.
  `node benchmarks/terminal/flood.mjs <repeats> '<command>'`; `XAXA_BENCH_APP`, `BENCH_LABEL`, `BENCH_BG=1`, `BENCH_TMP`.
- `benchmarks/terminal/ab.sh <patched binary> <repeats> '<command>'` — ABAB.
- `benchmarks/terminal/reference.sh <repeats> '<command>'` — alacritty/konsole.
- `benchmarks/terminal/pty_chunks.py '<command>'` — PTY read chunk sizes.
- `benchmarks/terminal/lib.mjs` — Xvfb + tauri-driver (port 4471) + isolated HOME, uses e2e-ui/helpers.mjs.

Note: an attempt was made to count Channel fetches with a PerformanceObserver, but custom protocol requests do not
show up in resource timing (always 0); this field is meaningless, the message count was not measured.

## After integration (`benchmarks/bin/flow/xaxa-terminal`)

Contents: `term::forward_coalesced` (equivalent of 05-1), sending the first chunk immediately when idle, ack-based flow control
(the frontend sends a `term_ack` every 128 KiB; the backend waits while unacknowledged data is >4 MiB, and continues after 2 s if no ack arrives).
Same method (flood.mjs, Xvfb, WebGL llvmpipe), under lock; ABAB for seq. Raw: `benchmarks/results/05/integration-flow.jsonl`.

| Scenario | baseline | flow |
|---|---|---|
| `seq 1 2000000` foreground (3 runs, ABAB) | 4353 / 3649 / 4214 ms (median **4214**) | 962 / 947 / 941 ms (median **947**, 4.4×) |
| ↳ WebKit RSS peak / app RSS peak | 980-1115 / 323-336 MiB | 567-601 / 197-198 MiB |
| ↳ chunks discarded | 0 | 0 |
| `yes \| head -c 200M` (baseline: the earlier single run) | **did not finish** in 900 s | **34.0 s / 31.9 s** |
| ↳ WebKit RSS peak / app RSS peak | 8.9 GB / 4.6 GB | 605 / 197 MiB ; 604 / 198 MiB |
| ↳ chunks discarded ("write data discarded") | **5,029,639** | **0 / 0** |
| `seq 1 2000000` background tab (1 run) | 7277 ms (earlier run) | **994 ms** |

Conclusion: with flow control, data loss dropped to zero on 200 MB of output (05-1 alone discarded 70 chunks) and the time is even shorter than
05-1 (38.2 → ~33 s); memory stayed flat at ~600 MiB. For reference alacritty 20.9 s, konsole 29.4 s (shell
`time`, a different definition). Background tab 7.3 s → 1.0 s. This is a single-run measurement and the cost in finding 3 (DOM
rendering in a hidden tab) was not measured separately; most of it appears to come from the message count.
