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

**[Download v0.9.41](https://github.com/kilicberkay/XAXA-Terminal/releases/tag/v0.9.41)** &nbsp;·&nbsp;
[Protocols](#supported-protocols) &nbsp;·&nbsp;
[Showcase](#feature-showcase) &nbsp;·&nbsp;
[Benchmarks](#verified-performance-v0934) &nbsp;·&nbsp;
[Architecture](#technical-architecture) &nbsp;·&nbsp;
[Security](#security--privacy) &nbsp;·&nbsp;
[Docs](docs/README.md)

</div>

---

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/terminal-sftp-dark.png">
  <img alt="XAXA Terminal v0.9.41: SSH session to web-01 with SFTP side panel, organized sidebar groups, and live server telemetry in the status bar" src="docs/screenshots/terminal-sftp-light.png" width="100%">
</picture>

<details>
<summary><b>Watch the product walkthrough (20 s — SSH, SFTP, split multi-exec, command palette, theme switch &amp; RDP)</b></summary>
<br>
<img alt="XAXA Terminal v0.9.41 product walkthrough" src="docs/demos/overview.gif" width="100%">
</details>

<sub>Screenshots and demos show the real v0.9.41 app on Linux, connected to local test servers. Host names, files and agent messages in them are sample data.</sub>

---

## Download & Quick Start

Pre-built installers for every release are published on [GitHub Releases](https://github.com/kilicberkay/xaxa-terminal/releases/latest) alongside `SHA256SUMS.txt` and GitHub SLSA build provenance attestations.

| Platform | Package (v0.9.41) | Size | Install |
| --- | --- | ---: | --- |
| **Windows (x64)** | `XAXA.Terminal_0.9.41_x64-setup.exe` | 7.18 MiB | Per-user NSIS installer (bundles ConPTY) |
| **Windows Portable** | `XAXA.Terminal_0.9.41_x64-portable.zip` | 9.44 MiB | Unzip & run `xaxa-terminal.exe` (`data/` next to binary) |
| **macOS (Apple Silicon / Intel)** | `XAXA.Terminal_0.9.41_aarch64.dmg` / `XAXA.Terminal_0.9.41_x64.dmg` | 9.48 / 10.16 MiB | Drag to Applications, or `brew install --cask kilicberkay/tap/xaxa-terminal` |
| **Debian / Ubuntu** | `XAXA.Terminal_0.9.41_amd64.deb` | 10.79 MiB | `sudo apt install ./XAXA.Terminal_0.9.41_amd64.deb` |
| **Fedora / openSUSE** | `XAXA.Terminal-0.9.41-1.x86_64.rpm` | 10.80 MiB | `sudo dnf install ./XAXA.Terminal-0.9.41-1.x86_64.rpm` |
| **Any Linux (x86_64)** | `XAXA.Terminal_0.9.41_amd64.AppImage` | 84.74 MiB | `chmod +x XAXA.Terminal_*.AppImage && ./XAXA.Terminal_*.AppImage` |
| **Arch Linux** | `PKGBUILD` + `SRCINFO` (release asset) | — | Download `PKGBUILD` and run `makepkg -si` |

On Debian / Ubuntu, Fedora and openSUSE you can add the [signed package repository](https://kilicberkay.github.io/XAXA-Terminal/) instead, and new versions come with your system updates:

```sh
# Debian 12+ / Ubuntu 22.04+
sudo wget -O /etc/apt/sources.list.d/xaxa-terminal.sources https://kilicberkay.github.io/XAXA-Terminal/xaxa-terminal.sources
sudo apt update && sudo apt install xaxa-terminal

# Fedora
sudo curl -fLo /etc/yum.repos.d/xaxa-terminal.repo https://kilicberkay.github.io/XAXA-Terminal/xaxa-terminal.repo
sudo dnf install xaxa-terminal

# openSUSE
sudo zypper addrepo https://kilicberkay.github.io/XAXA-Terminal/xaxa-terminal.repo
sudo zypper install xaxa-terminal
```

> [!IMPORTANT]
> Releases are not OS code-signed yet (Windows SmartScreen: **More info → Run anyway**; macOS Gatekeeper: `xattr -dr com.apple.quarantine "/Applications/XAXA Terminal.app"`). Verify downloads with `sha256sum -c SHA256SUMS.txt` or `gh attestation verify`. See [Installation Guide](docs/guides/INSTALLATION.md) and [Code Signing Policy](docs/CODE_SIGNING.md).

---

## Why XAXA Terminal

- **Strictly local-first.** Zero accounts, zero cloud sync servers, zero analytics. All credentials, host keys, and snippets live in one local `vault.xaxa` encrypted with **Argon2id** + **XChaCha20-Poly1305**. Want multi-device sync? Point the vault at Syncthing, Nextcloud, iCloud, or OneDrive — XAXA merges per-entry changes automatically.
- **Every remote protocol in one native window.** Local shells, SSH, SFTP/SCP, FTP/FTPS/FTPES, S3, WebDAV, VNC, RDP, Telnet, and serial ports — paired with a dual-pane file manager, port-forwarding dashboard, git project workspaces, and live CLI agent monitoring.
- **AI Bridge.** Local AI agents (Claude Code, Codex, OpenCode and other MCP clients) work on the SSH sessions you allow and never see a password or key. Off by default; each session is closed, read-only, ask or open, and one button ends everything.
- **Everything by keyboard.** `Ctrl+Shift+K` opens a key menu from anywhere, also from a terminal: one or two more keys run an action for Git, tabs, panes, files, sessions, transfers, side panels or a remote desktop. No list to learn: it shows what works right now.
- **Native footprint, measured speed.** A Rust Edition 2024 async core on the OS WebView instead of a bundled browser: **7.18–10.80 MiB** native installers, **98.1 ms** warm window startup (**124.7 ms** cold), and **0.10%** idle CPU.
- **Zero migration friction.** Import existing sessions directly from `~/.ssh/config`, MobaXterm, PuTTY / KiTTY, WinSCP, and FileZilla.

---

## Supported Protocols

Every protocol runs natively in Rust (`src-tauri/src/`) with zero external relays. Full capability matrix: [docs/guides/PROTOCOLS.md](docs/guides/PROTOCOLS.md).

| Protocol | Engine | Highlights |
| --- | --- | --- |
| **SSH** | `russh 0.66` (`ring`) | Password, keys, certs, FIDO2/`ssh-agent`, TOTP 2FA, post-quantum `mlkem768x25519`, multi-hop `ProxyJump`, `ProxyCommand`, `-L`/`-R`/`-D` tunnels, X11, Linux `/proc` server telemetry |
| **SFTP + SCP** | `russh-sftp 4.0` + `scp` | Side panel or dual-pane manager, automatic SCP fallback, pooled 4-channel transfers, server-side copy, pause/resume, SHA-256 verification, external editor round-trip, remote file version history |
| **FTP / FTPS / FTPES** | `suppaftp 13` + `rustls` | Plain FTP, Implicit FTPS (990), Explicit FTPES (`AUTH TLS`), auto passive/active probe, pooled parallel transfers and folder operations, pause/resume, pinned TLS certificates; atomic temp+rename saves with in-place fallback |
| **S3 & WebDAV / WebDAVS** | `reqwest 0.13` + `rustls` | AWS S3, Cloudflare R2, MinIO, B2, Spaces, Nextcloud/WebDAV; SigV4 auth, path-style endpoints, large downloads over up to 8 connections, binary/image preview; S3 rejects `.`/`..` key segments and disables redirects; WebDAV ETag `If-Match` safe saves, quota display, and write redirects refused |
| **RDP** | `ironrdp 0.19` + `libfreerdp3` | NLA/TLS only (no plain RDP), cert pinning, SSH jump tunnel, clipboard, audio, multi-monitor; runtime FreeRDP 3 bridge in Linux packages adds GFX H.264, RD Gateway & device redirection (official macOS `.dmg` uses IronRDP only) |
| **VNC** | Pure-Rust RFB 3.8 | Tight/JPEG/ZRLE with lossless settle, VeNCrypt X509 TLS pinning, SSH jump tunnel, dynamic resize, UTF-8 clipboard |
| **Local PTY** | `portable-pty` + ConPTY | `/etc/shells` on Linux/macOS; PowerShell 7, Windows PowerShell, `cmd`, Git Bash & WSL distros on Windows; per-terminal local CPU/RAM monitor |
| **Telnet, Serial & Tools** | `serial2`, pure-Rust RFC 854 | UART/COM/`by-id` serial ports, RFC 2217 Telnet, Expect auto-reply rules, ZMODEM CRC-16 transfers, Wake-on-LAN |

---

## Feature Showcase

<details>
<summary><b>Watch feature demos (v0.9.41 — SSH+SFTP, Split Multi-Exec, Command Palette &amp; RDP desktop)</b></summary>
<br>
<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/demos/ssh-sftp-transfer.gif"><img alt="SSH and SFTP side panel demo in XAXA Terminal" src="docs/demos/ssh-sftp-transfer.gif" width="100%"></a>
      <p align="center"><b>SSH + SFTP side panel</b> — terminal, remote folder actions &amp; server telemetry</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/demos/split-multi-exec.gif"><img alt="Split terminal and Multi-exec broadcast demo in XAXA Terminal" src="docs/demos/split-multi-exec.gif" width="100%"></a>
      <p align="center"><b>Split panes &amp; Multi-exec</b> — type once, execute simultaneously across panes</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/demos/command-palette-themes.gif"><img alt="Command Palette and Dark/Light theme switching demo in XAXA Terminal" src="docs/demos/command-palette-themes.gif" width="100%"></a>
      <p align="center"><b>Command palette &amp; themes</b> — instant fuzzy search, Dark/Light &amp; terminal settings</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/demos/remote-desktop.gif"><img alt="RDP session with a sample desktop and the session stats popover in XAXA Terminal" src="docs/demos/remote-desktop.gif" width="100%"></a>
      <p align="center"><b>Embedded RDP (FreeRDP 3)</b> — remote desktop in a tab with FPS, bandwidth &amp; channel telemetry</p>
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
    <td width="50%" valign="top">
      <a href="docs/screenshots/ai-bridge-approval-dark.png"><img alt="Approval question for a command that an AI agent wants to run on web-01" src="docs/screenshots/ai-bridge-approval-dark.png" width="100%"></a>
      <p align="center"><b>AI Bridge asks first</b> — the whole command, the server and the agent; allow once, for 15 minutes, or deny</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/ai-bridge-settings-dark.png"><img alt="AI Bridge settings with the switch, the default access and the setup for each agent" src="docs/screenshots/ai-bridge-settings-dark.png" width="100%"></a>
      <p align="center"><b>AI Bridge settings</b> — off by default; access per session and setup for each agent</p>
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
      <p align="center"><b>Dual-pane SFTP file manager</b> with resumable transfer queue, one question per conflicting file, folder comparison &amp; mirror sync</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/git-changes-dark.png"><img alt="Git changes dialog with a focused file, its diff, and the keys on its buttons" src="docs/screenshots/git-changes-dark.png" width="100%"></a>
      <p align="center"><b>Git changes by keyboard</b> (<code>Ctrl+Shift+G</code>) — arrows, <code>Space</code> stages, <code>D</code> discards after a question; send review notes to agents</p>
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
      <a href="docs/screenshots/vnc-desktop-dark.png"><img alt="VNC session with a sample desktop and the Session info stats popover" src="docs/screenshots/vnc-desktop-dark.png" width="100%"></a>
      <p align="center"><b>VNC (RFB 3.8)</b> — remote desktop with VeNCrypt TLS, lossless refresh &amp; stats</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/rdp-desktop-dark.png"><img alt="RDP session with a sample desktop and the Session info stats popover" src="docs/screenshots/rdp-desktop-dark.png" width="100%"></a>
      <p align="center"><b>RDP (FreeRDP 3 / IronRDP)</b> — remote desktop, multi-monitor, audio &amp; redactable screenshots</p>
    </td>
  </tr>
</table>

<details>
<summary><b>More views: S3 Storage, Home, Connection Manager, Command Palette, Terminal Settings, Shortcuts, Vault Lock, Clipboard History &amp; RTL Arabic</b></summary>
<br>
<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/ftp-s3-files-dark.png"><img alt="Dual-pane S3 object storage browser next to the local files" src="docs/screenshots/ftp-s3-files-dark.png" width="100%"></a>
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
      <p align="center"><b>Keyboard shortcuts cheat sheet</b> (<code>Ctrl+Shift+H</code> · 33 rebindable in Settings)</p>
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

## Keyboard

Press **`Ctrl+Shift+K`** (`⌘⇧K` on macOS) anywhere, also in a terminal, and the key menu shows what the next key does. Menus, tooltips and the command palette name the keys too.

<a href="docs/screenshots/key-menu-dark.png"><img alt="Key menu at the bottom of the window with the groups Git, tabs, panes, sessions, transfers and side panels" src="docs/screenshots/key-menu-dark.png" width="100%"></a>

| Keys | Action |
| --- | --- |
| `Ctrl+Shift+K`, then `G` `T` `W` `F` `S` `Q` `V` `D` | Git, tabs, panes, files, sessions, transfers, side panels, remote desktop |
| `Ctrl+Shift+K`, then `G P` · `G Shift+P` · `G N` | Pull · push · new branch, in the project of the focused pane |
| `Ctrl+Shift+K`, then `T` and `Left` / `Right` | Walk through the tabs until `Enter` or `Esc`; with `Shift` the tab moves |
| `Ctrl+Shift+G` | Git changes of the current project: arrows, `Space` stages, `Enter` opens the diff, `D` discards after a question, `Ctrl+Enter` commits |
| `Ctrl+Shift+Left` / `Right` | Tab on the left / right, also from a terminal |
| `Ctrl+Shift+P` · `Ctrl+Shift+H` | Command palette · list of all shortcuts |

33 shortcuts can be changed in Settings. Full list: **[docs/guides/KEYBOARD_SHORTCUTS.md](docs/guides/KEYBOARD_SHORTCUTS.md)**.

---

## Cross-Platform Support

Native builds are produced in CI for **Linux**, **Windows**, and **macOS**. Full OS matrix and verification status: [docs/guides/PLATFORMS.md](docs/guides/PLATFORMS.md).

| Capability | Linux (x86_64) | Windows (x64) | macOS (ARM64 & x64) |
| --- | --- | --- | --- |
| **WebView** | WebKitGTK 4.1 | Edge WebView2 | WKWebView |
| **Local shells** | `/etc/shells` | Bundled ConPTY, PowerShell, `cmd`, Git Bash, WSL | `/etc/shells` (+ Homebrew `PATH`) |
| **Embedded RDP** | `libfreerdp3` bridge + IronRDP fallback | IronRDP (pure Rust; external FreeRDP launcher supported) | IronRDP (official `.dmg` does not bundle the FreeRDP 3 bridge; external FreeRDP launcher supported) |
| **Remote file drag-out** | Direct to the drop folder on KDE, download-first elsewhere (GTK) | Direct to the drop folder (desktop, open Explorer folder), virtual COM streaming (`IDataObject`) elsewhere | Download-first (`drag`) |
| **Screenshot protection** | Not enforced by Linux compositors | Supported | Supported |
| **CI & verification** | CI + Docker lab + UI E2E + Nightly soak + Benchmarks | CI + Nightly UI E2E on Windows Server 2022 + Release smoke | CI + `.app` Release smoke (incl. Rosetta) |

---

## Verified Performance (v0.9.34)

All numbers below were measured on the **v0.9.34 release build** (`fd3eb777`, Linux x86_64, AMD Ryzen 7 7800X3D, 30.5 GiB RAM, FreeRDP 3.33.1). Full methodology, scope limitations, and sanitized raw datasets: **[docs/benchmarks/BENCHMARKS.md](docs/benchmarks/BENCHMARKS.md)** & [`docs/benchmarks/v0.9.34/`](docs/benchmarks/v0.9.34/).

| Measurement | Median | Detail / Range |
| --- | ---: | --- |
| **Warm / Cold window startup** (`n=10`) | **98.1 ms** / **124.7 ms** | P95: `101.9 ms` warm / `130.1 ms` cold |
| **Warm / Cold first contentful paint** (`n=5`) | **310.6 ms** / **341.6 ms** | P95: `342.6 ms` warm / `360.6 ms` cold |
| **Warm / Cold interactive ready** (`n=5`) | **331.6 ms** / **359.6 ms** | Includes `vault_status` IPC + first paint |
| **Idle memory (0 tabs, vault unlocked)** | **268.3 MiB** total USS | App backend **86.6 MiB** USS · PSS: `355.5 MiB` · RSS: `573.6 MiB` · Idle CPU: **0.10%** |
| **Active local terminal (+1 tab)** | **285.0 MiB** total USS | PSS: `375.4 MiB` · RSS: `601.1 MiB` · Idle CPU: **1.04%** |
| **RDP (FreeRDP 3) 5-cycle soak retention** | **+20.1 MiB** total USS (app **+16.3 MiB**) | Peak `491.5` → `360.5 MiB` closed (−131.0 MiB tree); app 68 threads / 62 fds (0/0 retention) |
| **Local 1M-line soak** | **+300.0 MiB** total retention* | Rust app **+1.2 MiB**; WebKitWebProcess delayed GC reclaimed −232.5 MiB next cycle |
| **Terminal flood (`seq 1 2000000`, WebGL)** | **1,248 ms** (~**11.38 MiB/s**) | `seq 1 1000000`: 622 ms (~10.56 MiB/s); 0 write-buffer discards |
| **SSH loopback connect + exec** (`n=10`) | **119.17 ms** | P95: `122.44 ms` · range `117.07 – 122.44 ms` |
| **SFTP 100 MiB (20 ms RTT, SHA-256)** | **356.3 MiB/s** down / **37.4 MiB/s** up | 0 ms loopback: `2,524.4` down / `258.5` MiB/s up |
| **FTP 100 MiB (20 ms RTT)** | **201.2 MiB/s** down / **254.2 MiB/s** up | 0 ms loopback: `2,934.5` down / `2,724.3` MiB/s up |
| **FTPES 100 MiB (20 ms RTT, TLS)** | **173.1 MiB/s** down / **238.1 MiB/s** up | 0 ms loopback: `1,444.5` down / `1,762.5` MiB/s up |
| **FTPS 100 MiB (20 ms RTT, TLS)** | **172.7 MiB/s** down / **240.1 MiB/s** up | 0 ms loopback: `1,675.8` down / `1,506.9` MiB/s up |
| **Native installer size (v0.9.41)** | **7.18 – 10.80 MiB** | `.exe` 7.18 · `.dmg` 9.48/10.16 · `.deb` 10.79 · `.rpm` 10.80 MiB |

*The v0.9.34 local soak's overall `pass` is `false` solely on total-USS retention due to delayed WebKitGTK GC; Rust app retention was +1.2 MiB, and global 25-round retention stayed at +96.7 MiB (limit 384 MiB, PASS). See [BENCHMARKS.md](docs/benchmarks/BENCHMARKS.md) for full soak details.*

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/benchmarks/charts/startup-latency-dark.svg">
  <img alt="XAXA Terminal v0.9.34 cold and warm startup latency chart" src="docs/benchmarks/charts/startup-latency-light.svg" width="100%">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/benchmarks/charts/transfer-throughput-dark.svg">
  <img alt="XAXA Terminal v0.9.34 SFTP, FTP, FTPES, and FTPS 100 MiB transfer throughput chart" src="docs/benchmarks/charts/transfer-throughput-light.svg" width="100%">
</picture>

---

## Technical Architecture

XAXA Terminal separates presentation (**Svelte 5** + `@xterm/xterm 6` in the OS WebView) from protocol execution and cryptography (**49 Rust modules** on `tokio 1.54`) across a lock-gated Tauri 2 IPC boundary (**297 commands** wrapped in `guard_locked`) and a token-authenticated loopback WebSocket for remote desktop frames. Deep dive: **[docs/architecture/ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md)**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/system-architecture-dark.svg">
  <img alt="XAXA Terminal v0.9.41 system architecture diagram" src="docs/diagrams/system-architecture-light.svg" width="100%">
</picture>

---

## Security & Privacy

Deep cryptographic specification & threat boundaries: **[docs/guides/SECURITY_MODEL.md](docs/guides/SECURITY_MODEL.md)** · Vulnerability reporting: **[SECURITY.md](SECURITY.md)** · Privacy policy: **[PRIVACY.md](PRIVACY.md)**.

| Control | Verified Implementation |
| --- | --- |
| **Accounts, cloud & telemetry** | None. Zero network calls except servers you connect to (and opt-in GitHub Releases update checks). |
| **Vault encryption (`vault.xaxa`)** | **Argon2id** (`64 MiB`, `t=3`, `p=1`) + **XChaCha20-Poly1305** AEAD (61-byte header AAD, fresh 24-byte nonce per write, atomic `0600` rename + verified `.bak`). |
| **Memory hygiene & IPC lock gate** | `zeroize` wipes keys & decrypted payloads on lock; `secrets.rs` never exposes passwords/keys to the WebView; `guard_locked` blocks non-allowlisted commands while locked; auto-lock on idle & OS sleep. |
| **Host & certificate trust** | Strict SSH `known_hosts` (`@revoked`, `@cert-authority`, comma-separated glob/negation patterns) + SHA-256 DER pinning for FTPS, VNC TLS, and RDP. Plain unencrypted RDP is disabled. |
| **Untrusted import & git hardening** | Untrusted vault imports strip startup commands, expect rules, `ProxyCommand`, tunnels, and RDP device redirection, and reject `known_hosts` marker lines plus wildcard/negated patterns. Failed SSH key generation removes partial/private files. App-run git disables repo hooks, neutralizes `uploadpack.packObjectsHook`, sets `GIT_ALLOW_PROTOCOL` and `fetch.all=false`, and rejects UNC or host-bearing `file://` remotes on every platform. |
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
- **[System Architecture](docs/architecture/ARCHITECTURE.md)** · **[Security Model](docs/guides/SECURITY_MODEL.md)** · **[Benchmarks (v0.9.34)](docs/benchmarks/BENCHMARKS.md)**
- **[Development & Testing](docs/guides/DEVELOPMENT.md)** · **[Platform Testing](docs/PLATFORM_TESTING.md)** · **[Troubleshooting & FAQ](docs/guides/TROUBLESHOOTING.md)** · **[Known Limitations](docs/guides/KNOWN_LIMITATIONS.md)**
- **[Product Metadata Manifest](docs/product-manifest.json)** — Machine-readable product, asset, release & benchmark JSON for website integration

---

## Contributing & License

Contributions, bug reports, and translations are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md), [SUPPORT.md](SUPPORT.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [CHANGELOG.md](CHANGELOG.md).

Released under the **[MIT License](LICENSE)** © 2026 Berkay KILIÇ.
