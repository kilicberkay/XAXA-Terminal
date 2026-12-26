# Benchmarks & Performance (v0.9.34)

Every measurement in this document was recorded directly against the **v0.9.34 release build** (`src-tauri/target/release/xaxa-terminal`, commit `fd3eb777`) using the repository's existing benchmark harnesses in [`benchmarks/`](../../benchmarks/) and [`src-tauri/`](../../src-tauri/). Raw, sanitized datasets are stored in [`docs/benchmarks/v0.9.34/`](v0.9.34/).

No synthetic estimates, no extrapolated figures, and no cross-hardware competitor comparisons are included. Section 5 lists the exact sizes of the published v0.9.41 release artifacts.

---

## Test Environment

| Parameter | Value |
| --- | --- |
| **Version / Commit** | `v0.9.34` (`fd3eb7775e4c440452ef7a863d381ccf6014f4ac`) |
| **Build Type** | Release (`npm run tauri build -- --no-bundle` + `libxaxa_freerdp.so`) |
| **Measured Date (UTC)** | `2026-12-19` (suite started `2026-12-19T22:07:58Z`) |
| **Operating System** | CachyOS (`Linux 7.3.9-2-cachyos x86_64`) |
| **CPU** | AMD Ryzen 7 7800X3D 8-Core Processor (16 logical CPUs) |
| **RAM** | 30.5 GiB |
| **Toolchain / Runtime** | `rustc 1.100.1`, Node `v26.15.0`, FreeRDP `3.33.1` |
| **Display Harness** | Headless `Xvfb` + private `dbus-run-session` + isolated `HOME` / `XDG_*` |
| **Raw Metadata** | [`v0.9.34/environment.json`](v0.9.34/environment.json) |

---

## 1. Startup Latency (Cold & Warm)

Measured with [`benchmarks/startup/startup.py`](../../benchmarks/startup/startup.py). **Cold** runs use a fresh `HOME`/`XDG_*` directory per iteration and evict the binary from the Linux page cache via `posix_fadvise(POSIX_FADV_DONTNEED)` (note: shared OS GTK/WebKit libraries remain mapped by the OS). **Warm** runs reuse a warmed `HOME` directory.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="charts/startup-latency-dark.svg">
  <img alt="XAXA Terminal v0.9.34 cold and warm startup latency chart" src="charts/startup-latency-light.svg" width="100%">
</picture>

| Metric | Mode | Runs | Median | P95 | Min – Max | Raw Data |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| **Window mapped** (`exec → window visible`) | Warm | 10 | **98.1 ms** | 101.9 ms | 94.6 – 101.9 ms | [`startup-window.json`](v0.9.34/startup-window.json) |
| **Window mapped** (`exec → window visible`) | Cold | 10 | **124.7 ms** | 130.1 ms | 123.2 – 130.1 ms | [`startup-window.json`](v0.9.34/startup-window.json) |
| **First Contentful Paint (FCP)** | Warm | 5 | **310.6 ms** | 342.6 ms | 306.3 – 342.6 ms | [`startup-driver.json`](v0.9.34/startup-driver.json) |
| **First Contentful Paint (FCP)** | Cold | 5 | **341.6 ms** | 360.6 ms | 327.9 – 360.6 ms | [`startup-driver.json`](v0.9.34/startup-driver.json) |
| **Interactive Ready** (`vault_status` IPC + first paint) | Warm | 5 | **331.6 ms** | 362.6 ms | 325.8 – 362.6 ms | [`startup-driver.json`](v0.9.34/startup-driver.json) |
| **Interactive Ready** (`vault_status` IPC + first paint) | Cold | 5 | **359.6 ms** | 379.6 ms | 345.9 – 379.6 ms | [`startup-driver.json`](v0.9.34/startup-driver.json) |

---

## 2. Memory Footprint (USS / PSS / RSS), Idle CPU & Lifecycle

Measured from Linux `/proc/<pid>/{stat,status,smaps_rollup,fd}` across the entire process tree (`xaxa-terminal` Rust backend + `WebKitWebProcess` + `WebKitNetworkProcess` + child shells) using [`benchmarks/resources/measure.mjs`](../../benchmarks/resources/measure.mjs) and [`benchmarks/resources/soak.mjs`](../../benchmarks/resources/soak.mjs).

> [!NOTE]
> **Metric definitions**:
> - **USS (Unique Set Size)**: `Private_Clean + Private_Dirty` — memory exclusively owned by the process, unaffected by shared OS library double-counting.
> - **PSS (Proportional Set Size)**: Private memory plus proportional share of shared libraries.
> - **RSS (Resident Set Size)**: Total resident pages including full size of shared libraries (inflated across multi-process WebKit trees).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="charts/memory-profile-dark.svg">
  <img alt="XAXA Terminal v0.9.34 USS and PSS memory profile chart" src="charts/memory-profile-light.svg" width="100%">
</picture>

### Idle & Single-Tab Footprint ([`resources.json`](v0.9.34/resources.json))

| State / Process | USS | PSS | RSS | Threads | FDs | Idle CPU (20 s) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Rust backend (`xaxa-terminal`) — 0 tabs** | **86.6 MiB** | 119.4 MiB | 203.7 MiB | 69 | 61 | 0.10% |
| `WebKitWebProcess` — 0 tabs | 157.4 MiB | 204.0 MiB | 305.8 MiB | 54 | 40 | 0.00% |
| `WebKitNetworkProcess` — 0 tabs | 24.3 MiB | 32.1 MiB | 64.1 MiB | 12 | 27 | 0.00% |
| **Full tree — Idle (0 tabs, vault unlocked)** | **268.3 MiB** | **355.5 MiB** | 573.6 MiB | 135 | 128 | **0.10%** |
| **Full tree — 1 active local terminal tab** | **285.0 MiB** | **375.4 MiB** | 601.1 MiB | 150 | 136 | **1.04%** |

### Tab Open/Close Lifecycle (10 cycles, [`resources.json`](v0.9.34/resources.json))

- **Rust `app` PSS slope (second half, cycles 5–10)**: `170.0 KiB / cycle`
- **File descriptors**: `129 → 129` (`0.0 / cycle`)
- **Leftover child shells**: `0`
- **Post-1M-line output (`seq 1 1000000`, 6.57 MiB)**: Rust `app` USS moved from `85.9 MiB` → `89.7 MiB` active → `87.2 MiB` after 10 s → **`85.6 MiB`** after tab close (+10 s). Total tree USS peaked at `491.4 MiB` while WebKit held the output and settled to `296.7 MiB` after close.

### Multi-Protocol Soak (5 protocols × 5 open/close cycles, [`soak.json`](v0.9.34/soak.json))

Run sequentially against the live Docker protocol lab (`local` 1M lines, `ssh` 1M lines, `sftp` 32 MiB upload, `vnc` RFB 3.8, `rdp` FreeRDP 3):

| Scenario | Cycles | Baseline USS | Peak Active USS | Final Closed USS | Growth (Last − First) | Retention vs. Scenario Base | App USS Retention | App Threads / FDs | Leftover Shells | Status |
| --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| **Local (1M lines)** | 5/5 | 262.9 MiB | 589.8 MiB | 562.9 MiB | +47.6 MiB | +300.0 MiB¹ | +1.2 MiB | −1 / +1 | 0 | FAIL — total retention > 256 MiB¹ |
| **SSH (1M lines)** | 5/5 | 558.3 MiB | 661.2 MiB | 574.7 MiB | −64.2 MiB | +16.4 MiB | +1.4 MiB | 0 / 0 | 0 | PASS |
| **SFTP (32 MiB upload)** | 5/5 | 574.8 MiB | 352.1 MiB | 342.3 MiB | +6.5 MiB | −232.5 MiB¹ | +3.5 MiB | 0 / 0 | 0 | PASS |
| **VNC (RFB 3.8)** | 5/5 | 342.2 MiB | 354.7 MiB | 340.3 MiB | −4.2 MiB | −1.9 MiB | −0.4 MiB | 0 / 0 | 0 | PASS |
| **RDP (FreeRDP 3)** | 5/5 | 340.4 MiB | 491.5 MiB | 360.5 MiB | +3.1 MiB | +20.1 MiB | **+16.3 MiB** | **0 / 0** | 0 | **PASS**² |
| **Global Retention (all 25 rounds)** | **25** | **262.9 MiB** | — | **359.5 MiB** | — | **+96.7 MiB** (limit 384 MiB) | — | — | **0** | **PASS** |

> ¹ **Honest note on WebKitGTK delayed GC**: During the `local` 1M-line flood scenario, Rust backend (`app`) retention was only **+1.2 MiB**, while `WebKitWebProcess` held **+299.0 MiB** (151.4 → 450.4 MiB) past the 4 s settle window, exceeding the 256 MiB per-scenario threshold by 44.0 MiB. On the following `sftp` cycle, WebKit GC fired and reclaimed **−232.5 MiB**, bringing global retention across all 5 protocols down to **+96.7 MiB** (limit 384 MiB, PASS). The run's overall `pass` is `false` solely because of the `local` scenario's total-USS retention check. On RDP close, the process tree dropped from the `491.5 MiB` session peak to `360.5 MiB` (**−131.0 MiB**).

> ² **New app-process retention gates in `soak.mjs`**: the v0.9.34 run evaluates `app-retention` (Rust `app` USS ≤ 64 MiB above the scenario baseline), `app-thread-retention` and `app-fd-retention` (each ≤ 8 above the scenario baseline). All five scenarios pass the app-retention gate (−0.4 to +16.3 MiB across scenarios; RDP +16.3 MiB), and all five pass the app thread/fd retention gates. RDP's `app` process returns to **68 threads / 62 fds** versus its 68 / 62 baseline (0 / 0 retention) after all five cycles.

---

## 3. Terminal Rendering Throughput & SSH Latency

### Terminal Flood Throughput (WebGL renderer, [`terminal-flood.json`](v0.9.34/terminal-flood.json))

Measured end-to-end from `Enter` keydown until `@xterm/xterm` finishes parsing the full output and triggers trailing BEL (`\a`), via [`benchmarks/terminal/flood.mjs`](../../benchmarks/terminal/flood.mjs):

| Workload | Payload Size | Renderer | Reps | Median Time | Effective Throughput | WriteBuffer Discards |
| --- | ---: | :---: | ---: | ---: | ---: | ---: |
| `seq 1 1000000` | 6.57 MiB | WebGL | 3 | **622 ms** (570–1,201 ms) | **10.56 MiB/s** | 0 |
| `seq 1 2000000` | 14.20 MiB | WebGL | 3 | **1,248 ms** (1,238–1,286 ms) | **11.38 MiB/s** | 0 |

### SSH Loopback Connect + Exec Latency ([`ssh-latency.json`](v0.9.34/ssh-latency.json))

Measured across 10 consecutive fresh Ed25519 SSH connections (`ControlMaster=no`) against the local Docker OpenSSH lab (`127.0.0.1:2222`, `ssh ... true`):

- **Median**: **119.17 ms** · **P95**: **122.44 ms** · **Min – Max**: `117.07 – 122.44 ms`

---

## 4. SFTP & FTP / FTPS / FTPES Transfer Throughput

Measured with the in-process `--release` Rust protocol benchmarks (`bench_sftp_transfer` and `ftp::bench`) backed by `tmpfs` (`/dev/shm`) to isolate protocol engine throughput from disk speed, at both **0 ms RTT** (loopback ceiling) and **20 ms simulated WAN RTT**. Every SFTP transfer is verified with **SHA-256**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="charts/transfer-throughput-dark.svg">
  <img alt="XAXA Terminal v0.9.34 SFTP, FTP, FTPES, and FTPS 100 MiB transfer throughput chart" src="charts/transfer-throughput-light.svg" width="100%">
</picture>

### SFTP Throughput ([`sftp-transfer.jsonl`](v0.9.34/sftp-transfer.jsonl), 3 reps, SHA-256 verified)

| Case | Direction | 0 ms RTT Median | 0 ms Time | 20 ms RTT Median | 20 ms Time | Peak RSS Delta (20 ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `rand-100M` (100 MiB) | Download | **2,524.4 MiB/s** | 0.040 s | **356.3 MiB/s** | 0.281 s | 5.9 MiB |
| `rand-100M` (100 MiB) | Upload | **258.5 MiB/s** | 0.387 s | **37.4 MiB/s** | 2.674 s | 0.0 MiB |
| `rand-10M` (10 MiB) | Download | **1,690.8 MiB/s** | 0.006 s | **56.1 MiB/s** | 0.178 s | 3.7 MiB |
| `rand-10M` (10 MiB) | Upload | **112.6 MiB/s** | 0.089 s | **21.6 MiB/s** | 0.462 s | 0.8 MiB |
| `rand-1M` (1 MiB) | Download | **565.7 MiB/s** | 0.002 s | **7.4 MiB/s** | 0.135 s | 0.0 MiB |
| `rand-1M` (1 MiB) | Upload | **12.1 MiB/s** | 0.083 s | **3.8 MiB/s** | 0.262 s | 0.8 MiB |
| `small1000` (1,000 files, 31.7 MiB) | Download | **19.5 MiB/s** | 1.620 s | **3.4 MiB/s** | 9.267 s | 0.0 MiB |
| `small1000` (1,000 files, 31.7 MiB) | Upload | **78.9 MiB/s** | 0.401 s | **1.8 MiB/s** | 18.077 s | 0.0 MiB |

*Note: Single-lane SFTP upload over 20 ms RTT (`37.4 MiB/s`) is bounded by the SSH channel window and `fsync@openssh.com` flush; SSH profiles support up to 4 parallel SFTP channels for large uploads ≥ 64 MiB.*

### FTP / FTPES / FTPS Throughput — 100 MiB ([`ftp-transfer.jsonl`](v0.9.34/ftp-transfer.jsonl), 3 reps)

| Protocol | Direction | 0 ms RTT Median | 20 ms RTT Median | Peak RSS (20 ms) |
| --- | --- | ---: | ---: | ---: |
| **FTP (Plain)** | Download / Upload | 2,934.5 / 2,724.3 MiB/s | **201.2 / 254.2 MiB/s** | 125.4 MiB |
| **FTPES (Explicit TLS)** | Download / Upload | 1,444.5 / 1,762.5 MiB/s | **173.1 / 238.1 MiB/s** | 125.7 MiB |
| **FTPS (Implicit TLS)** | Download / Upload | 1,675.8 / 1,506.9 MiB/s | **172.7 / 240.1 MiB/s** | 126.2 MiB |

---

## 5. Package & Bundle Sizes (v0.9.41 published)

Artifact sizes are the exact byte counts of the assets attached to the [`v0.9.41` GitHub Release](https://github.com/kilicberkay/XAXA-Terminal/releases/tag/v0.9.41) (published `2026-12-25T23:57:49Z`).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="charts/package-sizes-dark.svg">
  <img alt="XAXA Terminal v0.9.41 published release package sizes chart" src="charts/package-sizes-light.svg" width="100%">
</picture>

| Artifact | Size | Notes |
| --- | ---: | --- |
| `XAXA.Terminal_0.9.41_x64-setup.exe` | **7.18 MiB** (7,526,748 B) | Windows NSIS per-user installer (bundles ConPTY) |
| `XAXA.Terminal_0.9.41_aarch64.dmg` | **9.48 MiB** (9,937,664 B) | macOS Apple Silicon disk image (IronRDP; no FreeRDP bridge) |
| `XAXA.Terminal_0.9.41_x64-portable.zip` | **9.44 MiB** (9,899,916 B) | Windows portable archive |
| `XAXA.Terminal_0.9.41_x64.dmg` | **10.16 MiB** (10,650,854 B) | macOS Intel disk image (IronRDP; no FreeRDP bridge) |
| `XAXA.Terminal_0.9.41_aarch64.app.tar.gz` | **9.67 MiB** (10,136,087 B) | macOS Apple Silicon updater archive |
| `XAXA.Terminal_0.9.41_x64.app.tar.gz` | **10.27 MiB** (10,770,968 B) | macOS Intel updater archive |
| `XAXA.Terminal_0.9.41_amd64.deb` | **10.79 MiB** (11,315,774 B) | Debian/Ubuntu package (includes FreeRDP 3 bridge) |
| `XAXA.Terminal-0.9.41-1.x86_64.rpm` | **10.80 MiB** (11,322,717 B) | Fedora/openSUSE package (includes FreeRDP 3 bridge) |
| `XAXA.Terminal_0.9.41_amd64.AppImage` | **84.74 MiB** (88,861,176 B) | Self-contained Linux AppImage (bundles WebKitGTK/GTK) |
| Release binary (`xaxa-terminal`, Linux x86_64) | **24.36 MiB** (25,543,088 B) | v0.9.34 uncompressed ELF executable, commit `fd3eb777` |
| Frontend entry JS (`dist/assets/index-BkimwEMz.js`) | **448.5 KiB** (134.2 KiB gzip / 137,386 B) | v0.9.34 production build; CI budget enforces `<= 650 KiB` |

---

## Reproducing These Benchmarks

```sh
# 1. Build the exact release binary, FreeRDP 3 bridge and start the local Docker protocol lab
npm run tauri build -- --no-bundle
(cd src-tauri && sh c/build-bridge.sh "$(pwd)/target/release/libxaxa_freerdp.so")
src-tauri/tests/docker/lab.sh up

# 2. Run the full v0.9.34 benchmark suite (writes sanitized raw outputs to docs/benchmarks/v0.9.34/)
bash scripts/benchmarks/run-v0934-suite.sh

# 3. Regenerate dark & light SVG charts directly from the raw outputs
python3 scripts/benchmarks/render-charts.py

# 4. Stop the local Docker protocol lab
src-tauri/tests/docker/lab.sh down
```

### Scope & Limitations

- All measurements were collected on **Linux x86_64** (CachyOS, AMD Ryzen 7 7800X3D, 30.5 GiB RAM) under `Xvfb`. Windows (`WebView2` + ConPTY) and macOS (`WKWebView`) have different runtime memory and startup characteristics and were not benchmarked on this host.
- SFTP and FTP/FTPS throughput tests run against in-process servers over `tmpfs` with optional synthetic delay proxies to isolate protocol throughput from physical storage and network jitter.
- The 5-protocol soak ran 5 cycles per scenario against the local Docker protocol lab. The `local` scenario's total-USS retention exceeded the 256 MiB threshold because of delayed `WebKitWebProcess` GC (Rust `app` retention +1.2 MiB); this is recorded honestly in [`soak.json`](v0.9.34/soak.json) and the run's overall `pass` is `false`. A local soak report is benchmark evidence and does not replace the nightly `nightly-soak-report` artifact required by the release preflight.
- No third-party competitor benchmark numbers are shown because identical hardware/workload runs for other applications were not executed in this benchmark pass.
