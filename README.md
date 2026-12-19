<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/hero-header-dark.svg">
  <img alt="XAXA Terminal — Your server. Direct." src="docs/brand/hero-header-light.svg" width="100%">
</picture>

### Local-only SSH, SFTP, FTP/FTPS, S3, WebDAV, VNC, RDP, Telnet, serial & local terminal client for Windows, Linux, and macOS.

Built with **Tauri 2 (Rust)** and **Svelte 5**. No account. No cloud backend. No telemetry.

[![Latest release](https://img.shields.io/github/v/release/kilicberkay/xaxa-terminal?style=flat-square&color=C02863&label=release)](https://github.com/kilicberkay/xaxa-terminal/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/kilicberkay/xaxa-terminal/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/kilicberkay/xaxa-terminal/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/kilicberkay/xaxa-terminal?style=flat-square&color=4A4A52)](LICENSE)

**[Download v0.9.33](https://github.com/kilicberkay/xaxa-terminal/releases/latest)** &nbsp;·&nbsp;
[Protocols](#supported-protocols) &nbsp;·&nbsp;
[Showcase](#feature-showcase) &nbsp;·&nbsp;
[Benchmarks](#verified-performance-v0933) &nbsp;·&nbsp;
[Architecture](#technical-architecture) &nbsp;·&nbsp;
[Security](#security--privacy) &nbsp;·&nbsp;
[Docs](docs/README.md)

</div>

---

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/terminal-sftp-dark.png">
  <img alt="XAXA Terminal v0.9.33: SSH session to web-01 with SFTP side panel, organized sidebar groups, and live server telemetry in the status bar" src="docs/screenshots/terminal-sftp-light.png" width="100%">
</picture>

<details>
<summary><b>Watch live product walkthrough (23 s real recording — SSH, SFTP, split multi-exec, command palette, theme switch &amp; FreeRDP 3)</b></summary>
<br>
<img alt="Live XAXA Terminal v0.9.33 product walkthrough recorded from the compiled release binary" src="docs/demos/overview.gif" width="100%">
</details>

---

## Download & Quick Start

Pre-built installers for every release are published on [GitHub Releases](https://github.com/kilicberkay/xaxa-terminal/releases/latest) alongside `SHA256SUMS.txt` and GitHub SLSA build provenance attestations.

| Platform | Package (v0.9.33) | Size | Install |
| --- | --- | ---: | --- |
| **Windows (x64)** | `XAXA.Terminal_0.9.33_x64-setup.exe` | 6.4 MiB | Per-user NSIS installer (bundles ConPTY) |
| **Windows Portable** | `XAXA.Terminal_0.9.33_x64-portable.zip` | 8.4 MiB | Unzip & run `xaxa-terminal.exe` (`data/` next to binary) |
| **macOS (Apple Silicon / Intel)** | `…_aarch64.dmg` / `…_x64.dmg` | 8.3 / 8.9 MiB | Drag to Applications, or `brew install --cask kilicberkay/tap/xaxa-terminal` |
| **Debian / Ubuntu** | `XAXA.Terminal_0.9.33_amd64.deb` | 9.5 MiB | `sudo apt install ./XAXA.Terminal_0.9.33_amd64.deb` |
| **Fedora / openSUSE** | `XAXA.Terminal-0.9.33-1.x86_64.rpm` | 9.5 MiB | `sudo dnf install ./XAXA.Terminal-0.9.33-1.x86_64.rpm` |
| **Any Linux (x86_64)** | `XAXA.Terminal_0.9.33_amd64.AppImage` | 83.6 MiB | `chmod +x XAXA.Terminal_*.AppImage && ./XAXA.Terminal_*.AppImage` |
| **Arch Linux** | `PKGBUILD` + `SRCINFO` (release asset) | — | Download `PKGBUILD` and run `makepkg -si` |

> [!IMPORTANT]
> Releases are not OS code-signed yet (Windows SmartScreen: **More info → Run anyway**; macOS Gatekeeper: `xattr -dr com.apple.quarantine "/Applications/XAXA Terminal.app"`). Verify downloads with `sha256sum -c SHA256SUMS.txt` or `gh attestation verify`. See [Installation Guide](docs/guides/INSTALLATION.md) and [Code Signing Policy](docs/CODE_SIGNING.md).

---

## Why XAXA Terminal

- **Strictly local-first.** Zero accounts, zero cloud sync servers, zero analytics. All credentials, host keys, and snippets live in one local `vault.xaxa` encrypted with **Argon2id** + **XChaCha20-Poly1305**. Want multi-device sync? Point the vault at Syncthing, Nextcloud, iCloud, or OneDrive — XAXA merges per-entry changes automatically.
- **Every remote protocol in one native window.** Local shells, SSH, SFTP/SCP, FTP/FTPS/FTPES, S3, WebDAV, VNC, RDP, Telnet, and serial ports — paired with a dual-pane file manager, port-forwarding dashboard, git project workspaces, and live CLI agent monitoring.
- **Native footprint, measured speed.** A Rust Edition 2024 async core on the OS WebView instead of a bundled browser: **6.4–9.5 MiB** native installers, **96.7 ms** warm window startup (**122.9 ms** cold), and **0.05%** idle CPU.
- **Zero migration friction.** Import existing sessions directly from `~/.ssh/config`, MobaXterm, PuTTY / KiTTY, WinSCP, and FileZilla.

---

## Supported Protocols

Every protocol runs natively in Rust (`src-tauri/src/`) with zero external relays. Full capability matrix: [docs/guides/PROTOCOLS.md](docs/guides/PROTOCOLS.md).

| Protocol | Engine | Highlights |
| --- | --- | --- |
| **SSH** | `russh 0.66` (`ring`) | Password, keys, certs, FIDO2/`ssh-agent`, TOTP 2FA, post-quantum `mlkem768x25519`, multi-hop `ProxyJump`, `ProxyCommand`, `-L`/`-R`/`-D` tunnels, X11, Linux `/proc` server telemetry |
| **SFTP + SCP** | `russh-sftp 4.0` + `scp` | Side panel or dual-pane manager, automatic SCP fallback, pooled 4-channel transfers, pause/resume, SHA-256 verification, external editor round-trip, remote file version history |
| **FTP / FTPS / FTPES** | `suppaftp 13` + `rustls` | Plain FTP, Implicit FTPS (990), Explicit FTPES (`AUTH TLS`), auto passive/active probe, pooled parallel transfers, pinned TLS certificates |
| **S3 & WebDAV / WebDAVS** | `reqwest 0.13` + `rustls` | AWS S3, Cloudflare R2, MinIO, B2, Spaces, Nextcloud/WebDAV; SigV4 auth, path-style endpoints; WebDAV ETag `If-Match` safe saves & quota display |
| **RDP** | `ironrdp 0.13` + `libfreerdp3` | NLA/TLS only (no plain RDP), cert pinning, SSH jump tunnel, clipboard, audio, multi-monitor; runtime FreeRDP 3 bridge (Linux/macOS) adds GFX H.264, RD Gateway & device redirection |
| **VNC** | Pure-Rust RFB 3.8 | Tight/JPEG/ZRLE with lossless settle, VeNCrypt X509 TLS pinning, SSH jump tunnel, dynamic resize, UTF-8 clipboard |
| **Local PTY** | `portable-pty` + ConPTY | `/etc/shells` on Linux/macOS; PowerShell 7, Windows PowerShell, `cmd`, Git Bash & WSL distros on Windows; per-terminal local CPU/RAM monitor |
| **Telnet, Serial & Tools** | `serial2`, pure-Rust RFC 854 | UART/COM/`by-id` serial ports, RFC 2217 Telnet, Expect auto-reply rules, ZMODEM CRC-16 transfers, Wake-on-LAN |

---

## Feature Showcase

<details>
<summary><b>Watch feature demos (real v0.9.33 recordings — SSH+SFTP, Split Multi-Exec, Command Palette &amp; FreeRDP 3 desktop)</b></summary>
<br>
<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/demos/ssh-sftp-transfer.gif"><img alt="Live SSH and SFTP side panel demo in XAXA Terminal" src="docs/demos/ssh-sftp-transfer.gif" width="100%"></a>
      <p align="center"><b>SSH + SFTP side panel</b> — live terminal, remote folder actions &amp; server telemetry</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/demos/split-multi-exec.gif"><img alt="Live split terminal and Multi-exec broadcast demo in XAXA Terminal" src="docs/demos/split-multi-exec.gif" width="100%"></a>
      <p align="center"><b>Split panes &amp; Multi-exec</b> — type once, execute simultaneously across panes</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/demos/command-palette-themes.gif"><img alt="Live Command Palette and Dark/Light theme switching demo in XAXA Terminal" src="docs/demos/command-palette-themes.gif" width="100%"></a>
      <p align="center"><b>Command palette &amp; themes</b> — instant fuzzy search, Dark/Light &amp; terminal settings</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/demos/remote-desktop.gif"><img alt="Live FreeRDP 3 Ubuntu desktop session and live stats popover demo in XAXA Terminal" src="docs/demos/remote-desktop.gif" width="100%"></a>
      <p align="center"><b>Embedded RDP (FreeRDP 3)</b> — live Linux desktop stream with FPS, bandwidth &amp; channel telemetry</p>
    </td>
  </tr>
</table>
</details>

### Workspace, Files, Networking & Security Views

<table>
  <tr>
    <td colspan="2" valign="top">
      <a href="docs/screenshots/projects-agents-dark.png"><img alt="Projects view with inline git headers, linked worktrees, and live Claude Code and Codex agent status tracking" src="docs/screenshots/projects-agents-dark.png" width="100%"></a>
      <p align="center"><b>Projects &amp; CLI Agent Cockpit</b> — git headers, linked worktrees &amp; live OSC 7501 tracking for Claude Code, Codex, Gemini CLI &amp; more (zero built-in LLM or cloud)</p>
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top">
      <a href="docs/screenshots/file-manager-dark.png">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/file-manager-dark.png">
          <img alt="Dual-pane SFTP file manager with resumable transfer queue" src="docs/screenshots/file-manager-light.png" width="100%">
        </picture>
      </a>
      <p align="center"><b>Dual-pane SFTP file manager</b> with resumable transfer queue, folder comparison &amp; mirror sync</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/git-changes-dark.png"><img alt="Interactive Git Changes dialog with unified diff, staging, discard, and commit" src="docs/screenshots/git-changes-dark.png" width="100%"></a>
      <p align="center"><b>Interactive Git diff &amp; review</b> — stage, discard, commit &amp; send review notes to agents</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/local-terminal-dark.png"><img alt="Local terminal running git commands with live per-terminal CPU and RAM monitor popover open" src="docs/screenshots/local-terminal-dark.png" width="100%"></a>
      <p align="center"><b>Local terminal &amp; resource monitor</b> — per-terminal CPU, RAM &amp; process count</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/multi-exec-dark.png"><img alt="Four SSH sessions tiled with Multi-exec broadcast enabled" src="docs/screenshots/multi-exec-dark.png" width="100%"></a>
      <p align="center"><b>4-pane Multi-exec</b> with production guardrails &amp; paste confirmation</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/port-forwards-dark.png"><img alt="Port forwarding dashboard with active local, remote, and dynamic SOCKS5 tunnels and live byte counters" src="docs/screenshots/port-forwards-dark.png" width="100%"></a>
      <p align="center"><b>Port forwarding</b> — <code>-L</code>, <code>-R</code>, and SOCKS5 <code>-D</code> with live traffic counters</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/file-restore-dark.png"><img alt="Remote file version restore diff dialog" src="docs/screenshots/file-restore-dark.png" width="100%"></a>
      <p align="center"><b>Encrypted file version history</b> — diff before restoring any remote edit</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/external-edit-conflict-dark.png"><img alt="External editor conflict review dialog preventing accidental server overwrites" src="docs/screenshots/external-edit-conflict-dark.png" width="100%"></a>
      <p align="center"><b>Safe external editor round-trip</b> — blocks overwrites if server file changed</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/vnc-desktop-dark.png"><img alt="Live VNC session streaming an Ubuntu Linux desktop with htop, Mousepad, Thunar, and Session info stats popover" src="docs/screenshots/vnc-desktop-dark.png" width="100%"></a>
      <p align="center"><b>VNC (RFB 3.8)</b> — live Linux desktop with VeNCrypt TLS, lossless refresh &amp; stats</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/rdp-desktop-dark.png"><img alt="Live RDP FreeRDP 3 session streaming an Ubuntu Linux desktop with htop, nginx.conf in Mousepad, Thunar, and Session info stats popover" src="docs/screenshots/rdp-desktop-dark.png" width="100%"></a>
      <p align="center"><b>RDP (FreeRDP 3 / IronRDP)</b> — live desktop, multi-monitor, audio &amp; redactable screenshots</p>
    </td>
  </tr>
</table>

<details>
<summary><b>More views: S3 Storage, Home, Connection Manager, Command Palette, Terminal Settings, Shortcuts, Vault Lock, Clipboard History &amp; RTL Arabic</b></summary>
<br>
<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/ftp-s3-files-dark.png"><img alt="Dual-pane S3 object storage browser connected to MinIO" src="docs/screenshots/ftp-s3-files-dark.png" width="100%"></a>
      <p align="center"><b>S3, WebDAV &amp; FTP/FTPS</b> in the same dual-pane file workspace</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/home-screen-dark.png"><img alt="Home screen with quick actions and saved sessions" src="docs/screenshots/home-screen-dark.png" width="100%"></a>
      <p align="center"><b>Home screen</b> &amp; quick actions</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/connection-manager-dark.png"><img alt="New SSH Session connection profile dialog" src="docs/screenshots/connection-manager-dark.png" width="100%"></a>
      <p align="center"><b>Connection manager</b> — protocols, identities &amp; ProxyJump</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/command-palette-dark.png"><img alt="Command palette searching across projects, tabs, and actions" src="docs/screenshots/command-palette-dark.png" width="100%"></a>
      <p align="center"><b>Command palette</b> (<code>Ctrl+K</code> / <code>Ctrl+Shift+P</code>)</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/keyboard-shortcuts-dark.png"><img alt="Keyboard shortcuts cheat sheet modal" src="docs/screenshots/keyboard-shortcuts-dark.png" width="100%"></a>
      <p align="center"><b>Keyboard shortcuts cheat sheet</b> (<code>Ctrl+Shift+H</code> · 29 rebindable in Settings)</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/themes-settings-dark.png"><img alt="Settings dialog on Terminal tab showing font, scrollback, color scheme, default shell, and clipboard options" src="docs/screenshots/themes-settings-dark.png" width="100%"></a>
      <p align="center"><b>Terminal settings</b> — font, scrollback, color schemes &amp; clipboard options</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/clipboard-history-dark.png"><img alt="Encrypted clipboard history drawer" src="docs/screenshots/clipboard-history-dark.png" width="100%"></a>
      <p align="center"><b>Encrypted clipboard history</b> (secret-filtered, device-local)</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/vault-locked-dark.png"><img alt="Vault lock screen asking for master password" src="docs/screenshots/vault-locked-dark.png" width="100%"></a>
      <p align="center"><b>Vault auto-lock</b> (active sessions keep running safely)</p>
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top">
      <a href="docs/screenshots/settings-arabic-dark.png"><img alt="Settings dialog in Arabic with full right-to-left layout" src="docs/screenshots/settings-arabic-dark.png" width="100%"></a>
      <p align="center"><b>10 languages</b> including full Arabic right-to-left (RTL) layout</p>
    </td>
  </tr>
</table>
</details>

---

## Cross-Platform Support

Native builds are produced in CI for **Linux**, **Windows**, and **macOS**. Full OS matrix and verification status: [docs/guides/PLATFORMS.md](docs/guides/PLATFORMS.md).

| Capability | Linux (x86_64) | Windows (x64) | macOS (ARM64 & x64) |
| --- | --- | --- | --- |
| **WebView** | WebKitGTK 4.1 | Edge WebView2 | WKWebView |
| **Local shells** | `/etc/shells` | Bundled ConPTY, PowerShell, `cmd`, Git Bash, WSL | `/etc/shells` (+ Homebrew `PATH`) |
| **Embedded RDP** | `libfreerdp3` bridge + IronRDP fallback | IronRDP (pure Rust; external FreeRDP launcher supported) | `libfreerdp3` bridge + IronRDP fallback |
| **Remote file drag-out** | Download-first (GTK) | Virtual COM streaming (`IDataObject`) | Download-first (`drag`) |
| **Screenshot protection** | Not enforced by Linux compositors | Supported | Supported |
| **CI & verification** | CI + Docker lab + UI E2E + Nightly soak + Live screenshots/benchmarks | CI + Self-hosted Win11 UI E2E + Release smoke | CI + `.app` Release smoke (incl. Rosetta) |

---

## Verified Performance (v0.9.33)

All numbers below were measured on the **v0.9.33 release build** (`5a94b4b3`, Linux x86_64, AMD Ryzen 7 7800X3D, 30.5 GiB RAM, FreeRDP 3.33.1). Full methodology, scope limitations, and sanitized raw datasets: **[docs/benchmarks/BENCHMARKS.md](docs/benchmarks/BENCHMARKS.md)** & [`docs/benchmarks/v0.9.33/`](docs/benchmarks/v0.9.33/).

| Measurement | Median | Detail / Range |
| --- | ---: | --- |
| **Warm / Cold window startup** (`n=10`) | **96.7 ms** / **122.9 ms** | P95: `102.3 ms` warm / `127.4 ms` cold |
| **Warm / Cold interactive ready** (`n=5`) | **311.5 ms** / **343.2 ms** | Includes `vault_status` IPC + first paint |
| **Idle memory (0 tabs, vault unlocked)** | **85.1 MiB** app / **232.9 MiB** total USS | PSS: `314.0 MiB` · RSS: `578.8 MiB` · Idle CPU: **0.05%** |
| **Active local terminal (+1 tab)** | **250.0 MiB** total USS | `+17.1 MiB` USS delta · Idle CPU: **0.94%** |
| **RDP (FreeRDP 3) post-close retention** | **+10.7 MiB** USS (`448.5 → 314.4 MiB`) | `malloc_trim(0)` returns ~134 MiB on close (3-cycle soak) |
| **Terminal flood (`seq 1 2000000`, WebGL)** | **1,230 ms** (~**11.54 MiB/s**) | 0 write-buffer discards across 3 runs |
| **SFTP 100 MiB (20 ms RTT, SHA-256)** | **355.1 MiB/s** down / **38.2 MiB/s** up | 0 ms loopback: `2,632.2` down / `378.5` MiB/s up |
| **FTPES 100 MiB (20 ms RTT, TLS)** | **206.2 MiB/s** down / **239.4 MiB/s** up | 0 ms loopback: `1,982.4` down / `1,860.4` MiB/s up |
| **Native installer size (v0.9.33)** | **6.36 – 9.50 MiB** | `.exe` 6.36 · `.dmg` 8.33/8.91 · `.deb`/`.rpm` 9.50 MiB |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/benchmarks/charts/startup-latency-dark.svg">
  <img alt="XAXA Terminal v0.9.33 cold and warm startup latency chart" src="docs/benchmarks/charts/startup-latency-light.svg" width="100%">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/benchmarks/charts/transfer-throughput-dark.svg">
  <img alt="XAXA Terminal v0.9.33 SFTP, FTP, FTPES, and FTPS 100 MiB transfer throughput chart" src="docs/benchmarks/charts/transfer-throughput-light.svg" width="100%">
</picture>

---

## Technical Architecture

XAXA Terminal separates presentation (**Svelte 5** + `@xterm/xterm 6` in the OS WebView) from protocol execution and cryptography (**45 Rust modules** on `tokio 1.54`) across a lock-gated Tauri 2 IPC boundary (**276 commands** wrapped in `guard_locked`) and a token-authenticated loopback WebSocket for remote desktop frames. Deep dive: **[docs/architecture/ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md)**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/system-architecture-dark.svg">
  <img alt="XAXA Terminal v0.9.33 system architecture diagram" src="docs/diagrams/system-architecture-light.svg" width="100%">
</picture>

---

## Security & Privacy

Deep cryptographic specification & threat boundaries: **[docs/guides/SECURITY_MODEL.md](docs/guides/SECURITY_MODEL.md)** · Vulnerability reporting: **[SECURITY.md](SECURITY.md)**.

| Control | Verified Implementation |
| --- | --- |
| **Accounts, cloud & telemetry** | None. Zero network calls except servers you connect to (and opt-in GitHub Releases update checks). |
| **Vault encryption (`vault.xaxa`)** | **Argon2id** (`64 MiB`, `t=3`, `p=1`) + **XChaCha20-Poly1305** AEAD (61-byte header AAD, fresh 24-byte nonce per write, atomic `0600` rename + verified `.bak`). |
| **Memory hygiene & IPC lock gate** | `zeroize` wipes keys & decrypted payloads on lock; `secrets.rs` never exposes passwords/keys to the WebView; `guard_locked` blocks non-allowlisted commands while locked; auto-lock on idle & OS sleep. |
| **Host & certificate trust** | Strict SSH `known_hosts` (`@revoked`, `@cert-authority`) + SHA-256 DER pinning for FTPS, VNC TLS, and RDP. Plain unencrypted RDP is disabled. |
| **Untrusted import & git hardening** | Untrusted vault imports strip startup commands, expect rules, `ProxyCommand`, tunnels, and RDP device redirection. App-run git disables repo hooks and `GIT_ALLOW_PROTOCOL`; Windows blocks UNC paths. |
| **Supply chain** | Opt-in updates verified with embedded **Minisign** key; every release ships `SHA256SUMS.txt` and GitHub SLSA provenance attestations. |

---

## Build from Source

Requires **Node.js LTS**, **Rust (stable)**, and the Tauri 2 OS dependencies ([full prerequisites & Docker lab guide](docs/guides/DEVELOPMENT.md)):

```sh
git clone https://github.com/kilicberkay/xaxa-terminal.git
cd xaxa-terminal
npm ci
npm run tauri dev     # development mode with hot reload
npm run tauri build   # production bundles in src-tauri/target/release/bundle/
```

---

## Documentation

- **[Documentation Hub](docs/README.md)** — Full index of all guides
- **[Getting Started](docs/guides/GETTING_STARTED.md)** · **[Installation](docs/guides/INSTALLATION.md)** · **[Supported Platforms](docs/guides/PLATFORMS.md)**
- **[Supported Protocols](docs/guides/PROTOCOLS.md)** · **[Session Management](docs/guides/SESSION_MANAGEMENT.md)** · **[Configuration](docs/guides/CONFIGURATION.md)** · **[Keyboard Shortcuts](docs/guides/KEYBOARD_SHORTCUTS.md)**
- **[System Architecture](docs/architecture/ARCHITECTURE.md)** · **[Security Model](docs/guides/SECURITY_MODEL.md)** · **[Benchmarks (v0.9.33)](docs/benchmarks/BENCHMARKS.md)**
- **[Development & Testing](docs/guides/DEVELOPMENT.md)** · **[Platform Testing](docs/PLATFORM_TESTING.md)** · **[Troubleshooting & FAQ](docs/guides/TROUBLESHOOTING.md)** · **[Known Limitations](docs/guides/KNOWN_LIMITATIONS.md)**
- **[Product Metadata Manifest](docs/product-manifest.json)** — Machine-readable product, asset, release & benchmark JSON for website integration

---

## Contributing & License

Contributions, bug reports, and translations are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md), [SUPPORT.md](SUPPORT.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [CHANGELOG.md](CHANGELOG.md).

Released under the **[MIT License](LICENSE)** © 2026 Berkay KILIÇ.
