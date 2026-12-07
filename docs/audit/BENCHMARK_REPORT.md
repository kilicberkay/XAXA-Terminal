# Benchmark report (v0.9.0 → 0.9.1)

Environment and baselines: [PERFORMANCE_BASELINE.md](PERFORMANCE_BASELINE.md). Raw data is in `benchmarks/results/<agent>/`, scripts in `benchmarks/<area>/`, agent findings in `benchmarks/findings/`.

## Method

- **Build:** All timing measurements used a release build (`tauri build --no-bundle`). The baseline binary came from `d0270e3`, the new binary from the `release/0.9.1` branch.
- **Display and processes:** UI measurements ran under Xvfb through WebDriver (`tauri-driver` + `WebKitWebDriver`). Memory was read from `/proc/<pid>/smaps_rollup` (PSS/USS) across the whole application process tree.
- **SSH server:** A local, temporary `sshd` (OpenSSH 10.6p2) was used: random port, temporary host key and user key, and no real user configuration was read. `delay_proxy.py` (a TCP delay proxy) was used for latency measurements.
- **Serial runs:** Every timed run was serialized with a single `flock` lock. A/B runs alternated within the same lock session (ABAB).
- **Repetition and summary:** At least 3, mostly 5 repetitions were taken; the median is reported. Single-run rows are marked.
- **Privacy:** No real user vault, `~/.ssh` or production server was used. Synthetic data and fake credentials were used.

## Results

| Metric | Before | After | Improvement | Competitor | Verification |
| --- | --- | --- | --- | --- | --- |
| Local terminal `seq 1 2000000`, foreground | 4,214 ms | 947 ms | 4.4× | alacritty 0.45–0.53 s, konsole ~0.69 s | median of 3 runs; `terminal/ab.sh` |
| Same, background tab | 7,277 ms | 994 ms | 7.3× | — | 1 run |
| `yes \| head -c 200M` | did not finish in 900 s | 32–34 s | now finishes | alacritty 20.9 s, konsole 29.4 s | `terminal/flood.mjs` |
| Same scenario, dropped xterm chunks | 5,029,639 | 0 | no data loss | — | xterm write buffer counter |
| Same scenario, peak webview / app memory | 8.9 GB / 4.6 GB | 605 MiB / 198 MiB | ~15× / ~23× | — | smaps_rollup |
| `seq 1 5000000` recovery | 12.1–13.1 s | 3.9 s | 3.2× | — | `resources/ab-big.sh`, ABAB |
| Same scenario, peak total memory | 1.86–1.92 GB | ~680 MB | 2.8× | — | same |
| Same scenario, CPU-seconds | 27 | 4.4–4.9 | 5.8× | — | same |
| 67.8 MB local output, IPC messages | 186,000–294,000 | 1,031 | ~200× | — | `async/pty_chunks.py`, Rust test |
| SSH keystroke echo | 9.1–9.3 ms | 0.01–0.25 ms | ~40× | OpenSSH in the same range (not measured) | `ssh/flush_ab.py`, e2e `bench_echo` |
| SSH PTY bulk transfer | 117 MB/s | 120 MB/s | unchanged | — | same |
| SSH 200 MB, ProxyJump | 393 MB/s | 608 MB/s | +55% | OpenSSH 572 MB/s | `ssh/cfg_ab.py`, 5 runs ABAB |
| SSH connect + `true` | 39 ms | 39 ms | unchanged | OpenSSH 85–126 ms | `ssh/bench.py` |
| SSH 200 MB, aes256-gcm | 2,090 MB/s | unchanged | — | OpenSSH 1,333 MB/s | same |
| Startup JS | 1,704 kB | 1,057 kB | −38% | — | `startup/bundle-attrib.mjs` |
| DOMContentLoaded | 69 ms | 41 ms | −28 ms | — | `startup/startup.py`, 10+10 |
| UI ready, cold / warm | 320 / 284 ms | 297 / 259 ms | −23 / −25 ms | — | same |
| Release binary | 13,894,968 B | 14,071,744 B | +1.3% | — | includes bug fixes |
| Fresh start total PSS | 377 MB | not measured | — | — | no effect expected from the change |
| 20-tab open/close leak | none | none (fds and threads return) | — | — | `resources/ab-life.sh` |
| SFTP upload of 1000 small files, 20 ms RTT | 28.01 s | 24.54 s | −12.4% | OpenSSH sftp 62.86 s | SHA-256, 3 rounds; `transfer/compare.sh` |
| SFTP 100 MiB download / upload, 20 ms RTT | 243 / 64 MiB/s | same | — | OpenSSH 79 / 81 MiB/s | same; details in the [FileZilla comparison](FILEZILLA_COMPARISON.md) |

## Not measured

- Windows and macOS: Could not be run on this machine. CI builds and runs tests there but does not measure performance.
- Terminal rendering on a real GPU and a compositing desktop: Measurements were taken under Xvfb with software GL. Absolute times will differ on a real desktop; the ratios are expected to hold.
- Real remote servers and a real network: Only a local server and artificial latency (20 ms RTT) were used.
- Automated FileZilla measurement: Its UI cannot be scripted; the manual measurement procedure is in [`benchmarks/filezilla/PROCEDURE.md`](../../benchmarks/filezilla/PROCEDURE.md).
- The comparison with competing terminals is not fully equivalent: Competitors were measured with the shell's own `time`, XAXA with the time until the output reached the screen.

## Reproducing

Each script's arguments are listed in the first lines of the file. Examples:

```sh
benchmarks/ssh/sshd-up.sh <temp-dir> [port]
python3 benchmarks/ssh/bench.py <sshd-dir> <port> <payload> <russh-bench binary> <output.json> [repeats]
benchmarks/terminal/ab.sh <binary> <repeats> 'seq 1 2000000'      # needs Xvfb + tauri-driver
benchmarks/resources/ab-big.sh <old-binary> <new-binary> <output-dir> [N] [repeats]
python3 benchmarks/startup/startup.py ...                        # arguments at the top of the file
benchmarks/transfer/compare.sh <rounds> <scenarios> <output.jsonl> <x|o>:<label>[:<binary>] ...
```
