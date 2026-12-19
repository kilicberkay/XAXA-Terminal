# Benchmarks & Performance (v0.9.33)

Every measurement in this document was recorded directly against the **v0.9.33 production release build** (`src-tauri/target/release/xaxa-terminal`, commit `5a94b4b3`) using the repository's existing benchmark harnesses in [`benchmarks/`](../../benchmarks/) and [`src-tauri/`](../../src-tauri/). Raw, sanitized datasets are stored in [`docs/benchmarks/v0.9.33/`](v0.9.33/).

No synthetic estimates, no extrapolated figures, and no cross-hardware competitor comparisons are included.

---

## Test Environment

| Parameter | Value |
| --- | --- |
| **Version / Commit** | `v0.9.33` (`5a94b4b3841d4300a39e791a5a325a7e02c9b4c2`) |
| **Build Type** | Release (`npm run tauri build -- --no-bundle` + `libxaxa_freerdp.so`) |
| **Measured Date (UTC)** | `2026-12-19` |
| **Operating System** | CachyOS (`Linux 7.3.9-2-cachyos x86_64`) |
| **CPU** | AMD Ryzen 7 7800X3D 8-Core Processor (16 logical CPUs) |
| **RAM** | 30.5 GiB |
| **Toolchain / Runtime** | `rustc 1.100.1`, Node `v26.15.0`, FreeRDP `3.33.1` |
| **Display Harness** | Headless `Xvfb` + private `dbus-run-session` + isolated `HOME` / `XDG_*` |
| **Raw Metadata** | [`v0.9.33/environment.json`](v0.9.33/environment.json) |

---

## 1. Startup Latency (Cold & Warm)

Measured with [`benchmarks/startup/startup.py`](../../benchmarks/startup/startup.py). **Cold** runs use a fresh `HOME`/`XDG_*` directory per iteration and evict the binary from the Linux page cache via `posix_fadvise(POSIX_FADV_DONTNEED)` (note: shared OS GTK/WebKit libraries remain mapped by the OS). **Warm** runs reuse a warmed `HOME` directory.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="charts/startup-latency-dark.svg">
  <img alt="XAXA Terminal v0.9.33 cold and warm startup latency chart" src="charts/startup-latency-light.svg" width="100%">
</picture>

| Metric | Mode | Runs | Median | P95 | Min – Max | Raw Data |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| **Window mapped** (`exec → window visible`) | Warm | 10 | **96.7 ms** | 102.3 ms | 91.1 – 102.3 ms | [`startup-window.json`](v0.9.33/startup-window.json) |
| **Window mapped** (`exec → window visible`) | Cold | 10 | **122.9 ms** | 127.4 ms | 120.1 – 127.4 ms | [`startup-window.json`](v0.9.33/startup-window.json) |
| **First Contentful Paint (FCP)** | Warm | 5 | **295.5 ms** | 310.1 ms | 286.5 – 310.1 ms | [`startup-driver.json`](v0.9.33/startup-driver.json) |
| **First Contentful Paint (FCP)** | Cold | 5 | **326.2 ms** | 334.4 ms | 314.2 – 334.4 ms | [`startup-driver.json`](v0.9.33/startup-driver.json) |
| **Interactive Ready** (`vault_status` IPC + first paint) | Warm | 5 | **311.5 ms** | 327.1 ms | 302.5 – 327.1 ms | [`startup-driver.json`](v0.9.33/startup-driver.json) |
| **Interactive Ready** (`vault_status` IPC + first paint) | Cold | 5 | **343.2 ms** | 354.4 ms | 331.2 – 354.4 ms | [`startup-driver.json`](v0.9.33/startup-driver.json) |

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
  <img alt="XAXA Terminal v0.9.33 USS and PSS memory profile chart" src="charts/memory-profile-light.svg" width="100%">
</picture>

### Idle & Single-Tab Footprint ([`resources.json`](v0.9.33/resources.json))

| State / Process | USS | PSS | RSS | Threads | FDs | Idle CPU (20 s) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Rust backend (`xaxa-terminal`) — 0 tabs** | **85.1 MiB** | 110.0 MiB | 207.4 MiB | 69 | 61 | 0.05% |
| `WebKitWebProcess` — 0 tabs | 125.3 MiB | 175.5 MiB | 307.4 MiB | 54 | 40 | 0.00% |
| `WebKitNetworkProcess` — 0 tabs | 22.4 MiB | 28.5 MiB | 64.0 MiB | 12 | 27 | 0.00% |
| **Full tree — Idle (0 tabs, vault unlocked)** | **232.9 MiB** | **314.0 MiB** | 578.8 MiB | 135 | 128 | **0.05%** |
| **Full tree — 1 active local terminal tab** | **250.0 MiB** | **334.1 MiB** | 605.8 MiB | 152 | 136 | **0.94%** |

### Tab Open/Close Lifecycle (10 cycles, [`resources.json`](v0.9.33/resources.json))

- **Rust `app` PSS slope (second half)**: `15.8 KiB / cycle`
- **File descriptors**: `129 → 129` (`0.0 / cycle`)
- **Leftover child shells**: `0`
- **Post-1M-line output (`seq 1 1000000`, 6.57 MiB)**: Rust `app` USS moved from `85.4 MiB` → `89.3 MiB` active → returned to **`85.5 MiB`** 10 s after tab close.

### Multi-Protocol Soak (5 protocols × 3 open/close cycles, [`soak.json`](v0.9.33/soak.json))

Run sequentially against the live Docker protocol lab (`local` 1M lines, `ssh` 1M lines, `sftp` 32 MiB upload, `vnc` RFB 3.8, `rdp` FreeRDP 3):

| Scenario | Cycles | Baseline USS | Peak Active USS | Final Closed USS | Growth (Last − First) | Retention vs. Scenario Base | App USS Retention | App Threads / FDs | Leftover Shells | Status |
| --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| **Local (1M lines)** | 3/3 | 227.7 MiB | 516.9 MiB | 485.4 MiB | +7.4 MiB | +257.8 MiB¹ | +5.1 MiB | −1 / +1 | 0 | FAIL — total retention > 256 MiB¹ |
| **SSH (1M lines)** | 3/3 | 485.5 MiB | 557.3 MiB | 537.4 MiB | +3.4 MiB | +52.0 MiB | +0.1 MiB | 0 / 0 | 0 | PASS |
| **SFTP (32 MiB upload)** | 3/3 | 537.5 MiB | 315.5 MiB | 310.5 MiB | +5.6 MiB | −227.0 MiB¹ | +2.3 MiB | 0 / 0 | 0 | PASS |
| **VNC (RFB 3.8)** | 3/3 | 302.1 MiB | 313.8 MiB | 303.6 MiB | −0.6 MiB | +1.5 MiB | +0.5 MiB | 0 / 0 | 0 | PASS |
| **RDP (FreeRDP 3)** | 3/3 | 303.7 MiB | 448.5 MiB | 314.4 MiB | +5.0 MiB | +10.7 MiB | +5.2 MiB | **+16 / +19** | 0 | **FAIL** — app thread/fd retention (limit 8)² |
| **Global Retention (all 15 rounds)** | **15** | **227.7 MiB** | — | **313.7 MiB** | — | **+86.0 MiB** (limit 384 MiB) | — | — | **0** | **PASS** |

> ¹ **Honest note on WebKitGTK delayed GC**: During the `local` 1M-line flood scenario, Rust backend (`app`) retention was only **+5.1 MiB**, while `WebKitWebProcess` held **+252.8 MiB** past the 4 s settle window (exceeding the 256 MiB per-scenario threshold by 1.8 MiB). On the following `sftp` cycle, WebKitGC fired and reclaimed **−229.1 MiB**, bringing global retention across all 5 protocols down to **+86.0 MiB**. On RDP close, Linux `libc::malloc_trim(0)` immediately returned ~134 MiB of FreeRDP/frame buffer heap back to the OS (`448.5 MiB → 314.4 MiB`).

> ² **New app-process retention gates (evaluated from the same raw samples):** `soak.mjs` now also gates `app-retention` (Rust `app` USS ≤ 64 MiB above the scenario baseline; all scenarios pass at +0.1–5.2 MiB), `app-thread-retention` and `app-fd-retention` (each ≤ 8 above the scenario baseline). The recorded RDP rounds leave the Rust app at 83 threads / 81 fds versus 67 / 62 baseline (**+16 threads / +19 fds**), so RDP fails those checks and the run's overall `pass` is false. The raw JSON was recorded before the new check objects were added; its samples already contain the failure. `scripts/benchmarks/run-v0933-suite.sh` runs only **3 cycles**, while the release preflight requires the latest nightly artifact to have every scenario at **≥ 5 cycles** (nightly default: 10); a 3-cycle `v0.9.33/soak.json` cannot substitute for the nightly release gate.

---

## 3. Terminal Rendering Throughput & SSH Latency

### Terminal Flood Throughput (WebGL renderer, [`terminal-flood.json`](v0.9.33/terminal-flood.json))

Measured end-to-end from `Enter` keydown until `@xterm/xterm` finishes parsing the full output and triggers trailing BEL (`\a`), via [`benchmarks/terminal/flood.mjs`](../../benchmarks/terminal/flood.mjs):

| Workload | Payload Size | Renderer | Reps | Median Time | Effective Throughput | WriteBuffer Discards |
| --- | ---: | :---: | ---: | ---: | ---: | ---: |
| `seq 1 1000000` | 6.57 MiB | WebGL | 3 | **654 ms** (652–827 ms) | **10.05 MiB/s** | 0 |
| `seq 1 2000000` | 14.20 MiB | WebGL | 3 | **1,230 ms** (1,226–1,274 ms) | **11.54 MiB/s** | 0 |

### SSH Loopback Connect + Exec Latency ([`ssh-latency.json`](v0.9.33/ssh-latency.json))

Measured across 10 consecutive fresh Ed25519 SSH connections (`ControlMaster=no`) against the local Docker OpenSSH lab (`127.0.0.1:2222`, `ssh ... true`):

- **Median**: **119.56 ms** · **P95**: **122.66 ms** · **Min – Max**: `117.01 – 122.66 ms`

---

## 4. SFTP & FTP / FTPS / FTPES Transfer Throughput

Measured with the in-process `--release` Rust protocol benchmarks (`bench_sftp_transfer` and `ftp::bench`) backed by `tmpfs` (`/dev/shm`) to isolate protocol engine throughput from disk speed, at both **0 ms RTT** (loopback ceiling) and **20 ms simulated WAN RTT**. Every SFTP transfer is verified with **SHA-256**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="charts/transfer-throughput-dark.svg">
  <img alt="XAXA Terminal v0.9.33 SFTP, FTP, FTPES, and FTPS 100 MiB transfer throughput chart" src="charts/transfer-throughput-light.svg" width="100%">
</picture>

### SFTP Throughput ([`sftp-transfer.jsonl`](v0.9.33/sftp-transfer.jsonl), 3 reps, SHA-256 verified)

| Case | Direction | 0 ms RTT Median | 0 ms Time | 20 ms RTT Median | 20 ms Time | Peak RSS Delta (20 ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `rand-100M` (100 MiB) | Download | **2,632.2 MiB/s** | 0.038 s | **355.1 MiB/s** | 0.282 s | 9.7 MiB |
| `rand-100M` (100 MiB) | Upload | **378.5 MiB/s** | 0.264 s | **38.2 MiB/s** | 2.615 s | 0.8 MiB |
| `rand-10M` (10 MiB) | Download | **1,720.6 MiB/s** | 0.006 s | **71.8 MiB/s** | 0.139 s | 2.6 MiB |
| `rand-10M` (10 MiB) | Upload | **109.9 MiB/s** | 0.091 s | **19.9 MiB/s** | 0.502 s | 0.2 MiB |
| `rand-1M` (1 MiB) | Download | **586.6 MiB/s** | 0.002 s | **7.4 MiB/s** | 0.135 s | 0.2 MiB |
| `rand-1M` (1 MiB) | Upload | **12.1 MiB/s** | 0.083 s | **4.5 MiB/s** | 0.221 s | 0.8 MiB |
| `small1000` (1,000 files, 31.7 MiB) | Download | **18.6 MiB/s** | 1.701 s | **3.4 MiB/s** | 9.267 s | 0.1 MiB |
| `small1000` (1,000 files, 31.7 MiB) | Upload | **120.0 MiB/s** | 0.264 s | **1.7 MiB/s** | 18.273 s | 0.0 MiB |

*Note: Single-lane SFTP upload over 20 ms RTT (`38.2 MiB/s`) is bounded by the SSH channel window and `fsync@openssh.com` flush; SSH profiles support up to 4 parallel SFTP channels for large uploads ≥ 64 MiB.*

### FTP / FTPES / FTPS Throughput — 100 MiB ([`ftp-transfer.jsonl`](v0.9.33/ftp-transfer.jsonl), 3 reps)

| Protocol | Direction | 0 ms RTT Median | 20 ms RTT Median | Peak RSS (20 ms) |
| --- | --- | ---: | ---: | ---: |
| **FTP (Plain)** | Download / Upload | 3,430.4 / 3,294.0 MiB/s | **226.4 / 255.0 MiB/s** | 125.2 MiB |
| **FTPES (Explicit TLS)** | Download / Upload | 1,982.4 / 1,860.4 MiB/s | **206.2 / 239.4 MiB/s** | 125.9 MiB |
| **FTPS (Implicit TLS)** | Download / Upload | 1,968.7 / 1,826.1 MiB/s | **206.3 / 240.3 MiB/s** | 126.1 MiB |

---

## 5. Package & Bundle Sizes (v0.9.33)

Exact sizes from the published [`v0.9.33` GitHub Release](https://github.com/kilicberkay/xaxa-terminal/releases/tag/v0.9.33) and local production Vite build:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="charts/package-sizes-dark.svg">
  <img alt="XAXA Terminal v0.9.33 verified release package sizes chart" src="charts/package-sizes-light.svg" width="100%">
</picture>

| Artifact | Size | Notes |
| --- | ---: | --- |
| `XAXA.Terminal_0.9.33_x64-setup.exe` | **6.36 MiB** (6,669,744 B) | Windows NSIS per-user installer (bundles ConPTY) |
| `XAXA.Terminal_0.9.33_aarch64.dmg` | **8.33 MiB** (8,737,835 B) | macOS Apple Silicon disk image |
| `XAXA.Terminal_0.9.33_x64-portable.zip` | **8.35 MiB** (8,758,104 B) | Windows portable archive |
| `XAXA.Terminal_0.9.33_x64.dmg` | **8.91 MiB** (9,345,806 B) | macOS Intel disk image |
| `XAXA.Terminal_0.9.33_amd64.deb` | **9.50 MiB** (9,958,362 B) | Debian/Ubuntu package (includes FreeRDP 3 bridge) |
| `XAXA.Terminal-0.9.33-1.x86_64.rpm` | **9.50 MiB** (9,965,345 B) | Fedora/openSUSE package (includes FreeRDP 3 bridge) |
| `XAXA.Terminal_0.9.33_amd64.AppImage` | **83.58 MiB** (87,636,472 B) | Self-contained Linux AppImage (bundles WebKitGTK/GTK) |
| Release binary (`xaxa-terminal`, Linux x86_64) | **24.27 MiB** (25,444,144 B) | Uncompressed ELF executable |
| Frontend entry JS (`dist/assets/index-*.js`) | **448.2 KiB** (135.6 KiB gzip) | CI budget strictly enforces `<= 650 KiB` |

---

## Reproducing These Benchmarks

```sh
# 1. Build the exact release binary and start the local Docker protocol lab
npm run tauri build -- --no-bundle
eval "$(src-tauri/tests/docker/lab.sh up)"

# 2. Run the full v0.9.33 benchmark suite (writes sanitized raw outputs to docs/benchmarks/v0.9.33/)
bash scripts/benchmarks/run-v0933-suite.sh

# 3. Regenerate dark & light SVG charts directly from the raw outputs
python3 scripts/benchmarks/render-charts.py
```

### Scope & Limitations

- All measurements were collected on **Linux x86_64** (CachyOS, AMD Ryzen 7 7800X3D, 30.5 GiB RAM) under `Xvfb`. Windows (`WebView2` + ConPTY) and macOS (`WKWebView`) have different runtime memory and startup characteristics and were not benchmarked on this host.
- SFTP and FTP/FTPS throughput tests run against in-process servers over `tmpfs` with optional synthetic delay proxies to isolate protocol throughput from physical storage and network jitter.
- No third-party competitor benchmark numbers are shown because identical hardware/workload runs for other applications were not executed in this benchmark pass.
