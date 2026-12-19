# Platform testing and release gate

This document describes how XAXA Terminal is verified on Linux, Windows and macOS, including the
parts that need real machines or self-hosted infrastructure.

## Automated coverage

| Suite | Workflow / command | What it covers |
| --- | --- | --- |
| Rust unit + clippy + fmt | `.github/workflows/ci.yml` (`rust` matrix: Ubuntu 22.04/24.04, Windows, macOS) | Protocol logic, vault, parsers, platform cfg paths |
| Frontend tests + svelte-check + build + bundle budget | `.github/workflows/ci.yml` (`frontend`) | Svelte components, 10-locale parity, accessibility/RTL audits, lazy chunks |
| Backend e2e against the protocol lab | `.github/workflows/ci.yml` (`ubuntu-22.04`) | Real OpenSSH, Dropbear, legacy SSH, SFTP, ProFTPD FTP/FTPES/FTPS, vsftpd, Telnet, serial, plus RDP, VNC, MinIO S3 and rclone WebDAV |
| UI e2e (Linux, tauri-driver) | `.github/workflows/ui-e2e.yml` | Local, SSH, SFTP, FTP, Telnet, S3, WebDAV, VNC and RDP main flows, settings, tabs, language/RTL |
| Memory and stability soak | `.github/workflows/nightly.yml` (`schedule` + `workflow_dispatch`) | Local, SSH, SFTP, VNC and RDP repeated sessions; total/app USS growth/retention and thread/fd retention thresholds; JSON artifacts; optional heavy 150k-object S3/durability run |
| Windows self-hosted UI + resource measurement | `.github/workflows/windows-e2e.yml` (`schedule` + `workflow_dispatch`) | 4–5 main UI flows and `PrivateMemorySize64`/`WorkingSet64` on a real Windows 11 VM |
| Release package smoke | `.github/workflows/release.yml` | NSIS install and portable files (Windows), `.deb` + AppImage startup (Linux), `.app` startup (macOS) |

### Protocol lab (Linux)

`src-tauri/tests/docker/lab.sh` starts every protocol server on loopback (`127.0.0.1`) and prints
the `XAXA_E2E_*` variables; it is idempotent and stops with `lab.sh down`. It covers OpenSSH,
Dropbear, legacy SSH, SFTP, ProFTPD FTP/FTPES/FTPS, vsftpd, Telnet, serial, RDP (FreeRDP shadow
with a moving test pattern), VNC (x11vnc), MinIO S3, rclone WebDAV and two FTPS data-connection
certificates (valid and mismatched).

```sh
src-tauri/tests/docker/lab.sh up
eval "$(src-tauri/tests/docker/lab.sh env)"
# Protocol lab tests (skip tests whose env var is not set):
xvfb-run -a cargo test --manifest-path src-tauri/Cargo.toml --lib e2e::protocols -- --ignored --test-threads=1
xvfb-run -a cargo test --manifest-path src-tauri/Cargo.toml --lib e2e::lab::lab_ftps_data_connection_certificate -- --ignored --test-threads=1
# All ignored e2e tests, including the SSH/SFTP/FTP suite:
xvfb-run -a cargo test --manifest-path src-tauri/Cargo.toml --lib e2e -- --ignored --skip e2e::bench --test-threads=1
```

The S3 stress test (`lab_s3_stress_150k_objects`) is gated by `XAXA_E2E_S3_STRESS=1` and is run by
the nightly `workflow_dispatch` `heavy` option instead of normal CI. The lab binds loopback only.
For the Windows VM, run `packaging/linux/lab-relay.sh` on the Linux host while tests run (it relays
the test ports on `192.168.122.1` to loopback), and allow those ports in the host firewall for the
libvirt bridge only.

### Memory and stability soak

`benchmarks/resources/soak.mjs` runs repeated open/connect/close cycles for the local terminal
(large output), SSH large output, SFTP transfer, VNC and RDP, measures the app and WebKit process
tree (USS and `RssAnon`, threads and file descriptors) and fails when memory grows after the first
cycle or stays above the baseline after all tabs close. Run it under an isolated D-Bus session:

```sh
src-tauri/tests/docker/lab.sh up
eval "$(src-tauri/tests/docker/lab.sh env)"
dbus-run-session -- xvfb-run -a --server-args="-screen 0 1280x800x24 -noreset" \
  node benchmarks/resources/soak.mjs --app src-tauri/target/release/xaxa-terminal \
  --scenarios all --require-all --cycles 20 --out /tmp/xaxa-soak.json
```

The nightly workflow (`Nightly memory soak`, `.github/workflows/nightly.yml`) runs the same script
against the protocol lab and uploads the JSON report. It defaults to `--cycles 10` and thresholds
`--max-growth-mb 96` / `--max-retention-mb 256` / `--max-app-retention-mb 64` /
`--max-global-retention-mb 384` (the WebKit/GC delayed release is noisy; the Rust `app` process is
gated separately by app USS retention). Per scenario, `soak.mjs` checks total-USS accumulation and
retention, app USS retention (≤ 64 MiB above the scenario baseline), thread/fd accumulation (≤ 8
between the first and last closed rounds), app thread/fd retention (≤ 8 above the scenario baseline)
and no leftover shells. A clean run also needs the ≤ 384 MiB global total-USS retention check to
pass. The release preflight requires the latest nightly run for the tagged `main` commit to be green
and at most 36 hours old, and downloads its `nightly-soak-report` artifact to verify that all five
scenarios ran at least 5 cycles and passed all per-scenario checks plus global retention; use
`workflow_dispatch` on `main` to run it before tagging when needed. Note that
`scripts/benchmarks/run-v0933-suite.sh` records the v0.9.33 benchmark soak with `--cycles 3`, which is
below the ≥ 5-cycle requirement (and must equal `cyclesRequested`) enforced on the nightly artifact;
a 3-cycle `docs/benchmarks/v0.9.33/soak.json` cannot substitute for the nightly release gate.

## Windows

### VM and self-hosted runner

The reference environment is a Windows 11 (25H2 Enterprise) VM with 4 vCPU, 8 GiB RAM and an
80 GiB disk on KVM, with UEFI, Secure Boot and TPM 2.0. Take a clean snapshot after installation so
the 90-day evaluation can be reset in minutes. If the VM has no snapshot, keep a fresh export.

Install a GitHub Actions self-hosted runner **inside the VM** (not on the host) and give it the
labels `self-hosted`, `windows`, `x64`, `xaxa-vm`. The workflow selector is:

```yaml
runs-on: [self-hosted, windows, x64, xaxa-vm]
```

From an elevated PowerShell on the VM (create a registration token in the repository's
*Settings → Actions → Runners* page first):

```powershell
.\packaging\windows\setup-runner.ps1 `
  -RepoUrl https://github.com/kilicberkay/xaxa-terminal -Token <registration-token> `
  -Name xaxa-win11 -Labels xaxa-vm
```

The script downloads the latest `actions/runner` Windows x64 package, configures the labels and
registers the runner as a Windows service via `config.cmd --runasservice`. The workflow uses
Windows PowerShell 5.1 (`shell: powershell`, with `ExecutionPolicy Bypass` for the helper scripts),
so PowerShell 7 is not required. Remember to remove or re-register the runner after recreating the
VM from a snapshot.

Runner prerequisites inside the VM:

- Windows PowerShell 5.1 (built in), Node.js LTS, Rust stable (`x86_64-pc-windows-msvc`), Visual
  Studio C++ Build Tools and WebView2. No PowerShell 7 install is needed.
- `tauri-driver` (`cargo install tauri-driver --locked`).
- The test protocol lab reachable on the libvirt host address. On the Linux host run
  `packaging/linux/lab-relay.sh`; on the VM set repository variable `XAXA_WIN_LAB_HOST` to the host
  address (`192.168.122.1` by default) or adjust it in the workflow.
- `packaging/windows/get-msedgedriver.ps1` downloads the Edge WebDriver matching the VM's WebView2
  runtime during the workflow. Set `XAXA_E2E_NATIVE_DRIVER` on the runner if the VM is offline.

The workflow uses a throwaway VM: on Windows the Tauri/WebView2 data folders cannot be isolated by
environment variables, so it only runs with `CI=true` on a dedicated runner.

### Windows resource measurement

Windows has no `/proc`; memory is measured with `Get-Process` (`PrivateMemorySize64` and
`WorkingSet64`) for the app and its WebView2 child processes:

```powershell
# Idle launch baseline (throwaway VM only)
powershell -NoProfile -ExecutionPolicy Bypass -File benchmarks/windows/measure-resources.ps1 `
  -AppPath .\src-tauri\target\debug\xaxa-terminal.exe -HoldSeconds 30 -OutFile idle.json

# Attach to a running app while a UI test drives repeated sessions
powershell -NoProfile -ExecutionPolicy Bypass -File benchmarks/windows/measure-resources.ps1 -ProcessName xaxa-terminal -DurationSec 120 -OutFile live.json
```

The workflow uploads the JSON result as an artifact. Compare the settled numbers between runs and
watch for growth after repeated session open/close cycles.

### Manual Windows checklist (before a release)

1. Install the NSIS installer (`XAXA.Terminal_<version>_x64-setup.exe`) as a standard user, launch,
   create a vault, open a local shell, lock and unlock.
2. Extract the portable zip on a different path; verify the `data/` folder is created next to
   `xaxa-terminal.exe` and ConPTY files are present.
3. Install a newer build over the old one from the in-app updater; confirm tabs scrollback/session
   saving completes first.
4. Run alongside Windows Terminal: paste, ConPTY mouse input (vim/tmux), high DPI (150–200 %) and
   window restore.
5. Connect to the lab with SSH, SFTP, FTP, Telnet, VNC and RDP (self-signed certificate prompt,
   clipboard, resize, close) and confirm no leftover threads/handles or crash on exit.
6. Check close-to-tray, autostart, notification and screen-capture protection behavior.

## Linux desktop and distributions

### Automated package smoke

The release workflow runs `packaging/linux/smoke-deb.sh` and `packaging/linux/smoke-appimage.sh`
against the built bundles under Xvfb and an isolated D-Bus session. For Fedora/openSUSE RPMs run
the same check in a clean container (or on the release test machine):

```sh
docker run --rm -v "$PWD/$rpm:/tmp/xaxa.rpm:ro" -v "$PWD/packaging:/packaging:ro" fedora:41 \
  bash -c 'dnf -y -q install /tmp/xaxa.rpm xorg-x11-server-Xvfb dbus-daemon && bash /packaging/linux/smoke-rpm.sh /tmp/xaxa.rpm 8'
```

### Manual desktop checklist (Ubuntu 24.04 GNOME Wayland VM)

Use a snapshot before installing packages.

1. Install the `.deb` with `sudo apt install ./XAXA.Terminal_<version>_amd64.deb`; launch from the
   application menu, create a vault, open local/SSH tabs, verify the app indicator (install the
   GNOME AppIndicator extension if the tray extension is not enabled by default).
2. Run the AppImage (`chmod +x`, execute, then update from the previous AppImage and verify the
   in-app update signature check).
3. Test both Wayland and X11 sessions: window decorations, clipboard fallback helpers
   (`wl-copy`/`wl-paste` or `xclip`), tray menu, notifications and drag-and-drop.
4. Compare WebKitGTK runtime versions (Ubuntu 24.04 vs. rolling distro) for rendering and terminal
   input; check the `.desktop` file, icons, SSH/SFTP/Telnet URI handling.
5. On Fedora (or openSUSE), install the `.rpm` once before release and repeat the startup/local
   terminal/SSH smoke; Arch users validate the rendered `PKGBUILD` and `.SRCINFO` from the release.
6. Check keyboard shortcuts, high-DPI scaling, dark/light theme and RTL layout (Arabic) on the
   desktop session.

The primary development machine (KDE Plasma, X11) covers day-to-day testing; the Ubuntu 24.04 VM
covers GNOME Wayland differences.

## macOS

macOS is verified through CI only: macOS cannot be virtualized on non-Apple hardware, and
`tauri-driver` does not support macOS. `ci.yml` runs Rust tests on `macos-latest`. The release
build job runs `packaging/macos/smoke.sh` against the built `.app`: the binary must start in an
isolated `HOME`, stay up for 8 seconds and exit on `SIGTERM` with status 0 or 143 (a crash signal
fails). On the Apple Silicon runner the Intel (`x86_64`) target installs Rosetta before its smoke
test. This catches startup crashes but not UI layout issues; macOS-specific UI bugs are found by
user reports or on real Mac hardware if available. The Homebrew cask and both Intel/Apple Silicon
DMGs are built and uploaded by the release workflow.

## Release gate

Before tagging a release, all of these must be green:

1. CI: Rust tests/clippy/fmt on Linux (22.04 + 24.04), Windows and macOS; frontend tests, check and
   build; backend protocol-lab e2e; bundle budget and packaging checks.
2. UI e2e on Ubuntu (all protocol main flows including RDP/VNC/S3/WebDAV).
3. The latest nightly memory/stability soak on `main` (the release preflight gate checks it).
4. Windows: latest self-hosted VM workflow green, plus the manual checklist above (15 minutes).
5. Linux: `.deb`/AppImage smoke green in release build and Ubuntu 24.04 VM manual checklist
   (10 minutes); Fedora RPM install smoke before the release.
6. macOS: CI Rust tests and release `.app` smoke green.

The `release.yml` preflight also verifies version parity across `package.json`, `Cargo.toml` and
`tauri.conf.json`, waits for CI and UI e2e on the tagged commit, and runs `cargo deny` and npm
audits before building. Packages are not OS code-signed yet; see `docs/CODE_SIGNING.md`.
