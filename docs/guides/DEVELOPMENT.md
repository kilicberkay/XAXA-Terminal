# Development & Build Setup

This guide covers building XAXA Terminal from source, running unit/integration tests, starting the local Docker protocol lab, and reproducing benchmarks and screenshots.

## Prerequisites

- **[Node.js](https://nodejs.org/) LTS** (npm included)
- **[Rust](https://rustup.rs/) stable** (Edition 2024)
- **Tauri 2 OS dependencies**:
  - **Debian / Ubuntu**:
    ```sh
    sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libssl-dev \
      libxdo-dev libayatana-appindicator3-dev librsvg2-dev patchelf
    ```
    Optional FreeRDP 3 development headers (for building `libxaxa_freerdp.so`):
    ```sh
    sudo apt install libfreerdp-dev libfreerdp-client3-dev libwinpr3-dev
    ```
  - **Fedora**:
    ```sh
    sudo dnf group install "c-development"
    sudo dnf install webkit2gtk4.1-devel openssl-devel libxdo-devel \
      libappindicator-gtk3-devel librsvg2-devel patchelf
    ```
  - **Arch Linux**:
    ```sh
    sudo pacman -S --needed base-devel webkit2gtk-4.1 openssl xdotool \
      libappindicator-gtk3 librsvg patchelf freerdp
    ```
  - **Windows**: Microsoft C++ Build Tools (*Desktop development with C++*) and WebView2 Runtime.
  - **macOS**: Xcode Command Line Tools (`xcode-select --install`).

## Run & build from source

```sh
git clone https://github.com/kilicberkay/xaxa-terminal.git
cd xaxa-terminal
npm ci

# Development mode (hot reload)
npm run tauri dev

# Production release binary only (fast iteration)
npm run tauri build -- --no-bundle

# Full release bundles (src-tauri/target/release/bundle/)
npm run tauri build
```

## Verification & test suites

### 1. Frontend type-checking, unit tests & bundle gate

```sh
npm run check   # svelte-check --tsconfig ./tsconfig.json
npm test        # Vitest (115 test files, includes bundle budget & a11y/RTL audits)
npm run build   # Production Vite build (dist/)
```

### 2. Rust formatting, linting & unit tests

```sh
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

### 3. Local Docker protocol lab & E2E suites

The repository ships a complete 14-service local test lab (`src-tauri/tests/docker/compose.yml`) covering OpenSSH, ProxyJump, Dropbear, legacy SHA-1 SSH, ProFTPD (FTP/FTPES/FTPS), vsftpd, pyftpdlib FTPS pin validation, Telnet, MinIO (S3), rclone (WebDAV), FreeRDP 3 shadow server, x11vnc, and a `socat` serial PTY pair:

```sh
# Start all lab services and export XAXA_E2E_* variables
eval "$(src-tauri/tests/docker/lab.sh up)"

# Run Rust E2E tests (sharded across 4 workers)
xvfb-run -a --server-args="-screen 0 1920x1080x24 -noreset" \
  src-tauri/tests/docker/lab.sh e2e

# Run full WebDriver UI E2E tests (requires tauri-driver + WebKitWebDriver)
npm run tauri build -- --debug --no-bundle
env -u WAYLAND_DISPLAY dbus-run-session -- xvfb-run -a --server-args="-screen 0 1920x1080x24 -noreset" \
  node --test --test-concurrency=1 --test-reporter=spec e2e-ui/app.test.mjs e2e-ui/helpers.test.mjs

# Tear down lab containers
src-tauri/tests/docker/lab.sh down
```

> [!TIP]
> Because XAXA Terminal uses `tauri-plugin-single-instance` (D-Bus on Linux), always wrap automated UI runs and benchmarks in `dbus-run-session -- xvfb-run -a ...` with `WAYLAND_DISPLAY` unset so they never collide with a running desktop instance.

### 4. Reproducing benchmarks & visual captures

- **Benchmarks**: `scripts/benchmarks/run-v0934-suite.sh` runs startup, memory/CPU, multi-protocol soak, terminal flood, SFTP, and FTP/FTPS benchmarks against `src-tauri/target/release/xaxa-terminal`. Chart SVGs regenerate via `scripts/benchmarks/render-charts.py`.
- **Architecture diagrams**: `scripts/diagrams/render-diagrams.py`.
- **Live screenshots & demos**: the four scripts in `scripts/capture/` drive the real app via `tauri-driver` + Docker protocol lab; the remote desktop can be any test server (`XAXA_DEMO_RDP`, `XAXA_DEMO_VNC`), and each SSH host can be its own container (`XAXA_DEMO_SSH_DOMAIN`). The published v0.9.40 images were not made with them: they show the frontend in headless Chromium with a simulated backend and sample data.

For CI matrices, the Windows UI runner, and the 6-point release gate, see [docs/PLATFORM_TESTING.md](../PLATFORM_TESTING.md).
