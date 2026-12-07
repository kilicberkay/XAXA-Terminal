# Performance baseline (v0.9.0)

Base commit `d0270e3` (v0.9.0). Measurements were taken on the local machine on 6 December 2026. Raw data and scripts are under [`benchmarks/`](../../benchmarks).

## Environment

| Field | Value |
| --- | --- |
| Operating system | CachyOS Linux, kernel 7.3.7-2-cachyos, x86_64 |
| CPU / memory | 8 cores, 30 GB RAM |
| Display / WebView | Xvfb, software GL in the measurements; WebKitGTK 2.54.4 (per the Codex platform report) |
| File system | btrfs (`/home`), tmpfs (`/tmp`) |
| Toolchain | rustc 1.100.1, Node 26.14.0 |
| Competitors | FileZilla 3.72.1, OpenSSH 10.6p2 (`ssh`, `sftp`, `sshd`), alacritty, konsole |
| Missing tools | hyperfine, perf, cargo-bloat/audit/deny/flamegraph, pidstat, smem, vsftpd, pyftpdlib (not installed) |

Other agents (including Codex's 12 agents) were running on the same machine during the measurements. Every run that measured time was serialized with `flock`; A/B comparisons were run alternately (ABAB) in the same lock session. Single-run measurements are noted in the table.

## Build and package

| Metric | v0.9.0 |
| --- | --- |
| Release binary (`tauri build --no-bundle`) | 13,894,968 bytes |
| Release build time (warm dependency cache) | 2 min 6 s wall, 5 min 16 s user |
| JS loaded at startup | 1,704 kB (`file-manager` 945 kB, `xterm` 505 kB, `index` 197 kB, `settings` 57 kB) |
| `dist/` | 2.0 MB |
| `cargo check --all-targets` clean | 1 min 06 s |
| `npm run check` | ~3.2 s (cold 11.5 s) |
| `npm test` | 11–16 s (51 files, 1289 tests) |
| Dependencies | 27 direct, 447 unique crates (Linux), multiple versions in ~35 crates |

## Runtime

| Scenario | v0.9.0 | Source |
| --- | --- | --- |
| Fresh start, total PSS / USS | 377 MB / 290 MB (app 123, WebKitWebProcess 218, NetworkProcess 37) | 07 |
| Idle CPU, no tabs / 1 local tab | 0.02–0.05% / 0.80–0.86% (0.30% with cursor blink off) | 07 |
| UI ready, cold / warm (10+10) | 320 ms / 284 ms; DOMContentLoaded 69 ms | 08 |
| Local terminal `seq 1 2000000`, foreground | median 4,214 ms (3 runs) | 05 |
| Local terminal `seq 1 2000000`, background tab | 7,277 ms (1 run) | 05 |
| Local terminal `yes \| head -c 200M` | did not finish in 900 s; 5,029,639 chunks dropped; webview 8.9 GB, app 4.6 GB | 05 |
| Local terminal `seq 1 5000000` | recovery 12.1–13.1 s; peak total 1.86–1.92 GB; 27 CPU-s | 07 |
| Local PTY IPC messages (67.8 MB `cat`) | 186,000–294,000 messages, average ~240 B | 01, 02 |
| SSH keystroke echo (in-process server) | median 9.1–9.3 ms | 01, 03 |
| SSH connect + `true` | 39 ms (OpenSSH 85–126 ms) | 03 |
| SSH 200 MB, no PTY, chacha20 / aes256-gcm | 682 / 2,090 MB/s (OpenSSH 593 / 1,333) | 03 |
| SSH 200 MB, ProxyJump | 386–417 MB/s (OpenSSH 572) | 03 |
| Open/close 20 tabs | fd 57→57, threads return, no leftover processes | 07 |

## Existing test failures

At baseline, `npm test`, `npm run check`, `cargo fmt`, `cargo clippy -D warnings` and `cargo test` passed. According to the Codex report, a transient editor test failed once in the full Rust run with a `Text file busy` error (CI-03, fixed by Codex). In the full vitest run under load, one test each from `app.connect.test.ts` and `app.test.ts` failed with a timeout; they passed when run alone (agent 09).
